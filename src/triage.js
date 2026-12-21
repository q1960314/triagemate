// Shared triage logic for TriageMate.
//
// Every function in this file is used by two entry points:
//   - the issue-panel resolver (src/resolvers/index.js), invoked from the UI Kit frontend
//   - the Rovo action functions (src/index.js), invoked by the Rovo agent or MCP clients
//
// All reads go through api.asUser() so Jira itself enforces the invoking user's
// permissions. Nothing in this file invents data: every reason in a suggestion
// names a real issue field, a real linked issue key, or a real project label.

import api, { route } from '@forge/api';
import { PRIORITIES, scorePriority, suggestLabels, rankAssignees } from './triage-core.js';

// A Jira issue key looks like PROJ-123: letters, then a dash, then digits.
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9]+-\d+$/;
const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9]+$/;

function isValidIssueKey(issueKey) {
  return typeof issueKey === 'string' && ISSUE_KEY_PATTERN.test(issueKey.trim().toUpperCase());
}

function normalizeIssueKey(issueKey) {
  return issueKey.trim().toUpperCase();
}

// Turn an Atlassian Document Format (ADF) description into plain text so the
// scoring rules can read it. Unknown node types are walked, not dropped, so
// no text is silently lost.
function adfToText(node) {
  if (!node) {
    return '';
  }
  if (typeof node === 'string') {
    return node;
  }
  if (node.type === 'text') {
    return node.text || '';
  }
  if (Array.isArray(node.content)) {
    // Paragraphs and headings get a line break; inline nodes join directly.
    const joiner = node.type === 'paragraph' || node.type === 'heading' ? '\n' : '';
    return node.content.map(adfToText).join(joiner);
  }
  return '';
}

function truncate(text, maxLength) {
  if (!text || text.length <= maxLength) {
    return text || '';
  }
  return `${text.slice(0, maxLength)}…`;
}

// Low-level helper: call the Jira REST API as the invoking user and parse the
// JSON body. The first argument must be a Route built with the `route` tag
// from @forge/api: only single values may be interpolated, never a whole path
// string (the tag rejects path separators inside interpolations). On a
// non-2xx response it returns { ok: false, status, message } instead of
// throwing, so callers can turn it into a user-facing error.
async function requestJiraJson(routeObject, options) {
  const response = await api.asUser().requestJira(routeObject, {
    headers: { Accept: 'application/json' },
    ...options,
  });
  if (!response.ok) {
    let message = `Jira API returned HTTP ${response.status}`;
    try {
      const body = await response.text();
      if (body) {
        message = `${message}: ${truncate(body, 300)}`;
      }
    } catch (error) {
      // The status line alone is enough; ignore body-read failures.
    }
    return { ok: false, status: response.status, message };
  }
  // Jira write calls (e.g. PUT /issue) answer 204 No Content: there is no
  // body to parse, and response.json() on an empty body throws
  // "Unexpected end of JSON input" even though the write succeeded. Read
  // text first; an empty body means no data, not an error.
  const text = await response.text();
  if (!text) {
    return { ok: true, data: null };
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch (error) {
    return { ok: true, data: text };
  }
}

// Pick the fields the rest of the app needs out of a raw /issue response and
// drop everything else, so action payloads stay small and predictable.
function normalizeIssue(raw) {
  const fields = raw.fields || {};
  const linkedIssues = (fields.issuelinks || []).map((link) => {
    const other = link.outwardIssue || link.inwardIssue || {};
    const otherFields = other.fields || {};
    return {
      key: other.key,
      relationship: link.type ? link.type.name : '',
      direction: link.outwardIssue ? 'outward' : 'inward',
      summary: otherFields.summary || '',
      status: otherFields.status ? otherFields.status.name : '',
      priority: otherFields.priority ? otherFields.priority.name : '',
      type: otherFields.issuetype ? otherFields.issuetype.name : '',
    };
  }).filter((linked) => linked.key);
  return {
    key: raw.key,
    summary: fields.summary || '',
    description: truncate(adfToText(fields.description), 2000),
    type: fields.issuetype ? fields.issuetype.name : '',
    status: fields.status ? fields.status.name : '',
    priority: fields.priority ? fields.priority.name : '',
    labels: Array.isArray(fields.labels) ? fields.labels : [],
    assignee: fields.assignee ? {
      accountId: fields.assignee.accountId,
      displayName: fields.assignee.displayName,
    } : null,
    reporter: fields.reporter ? {
      accountId: fields.reporter.accountId,
      displayName: fields.reporter.displayName,
    } : null,
    projectKey: fields.project ? fields.project.key : '',
    projectName: fields.project ? fields.project.name : '',
    created: fields.created || '',
    updated: fields.updated || '',
    duedate: fields.duedate || '',
    linkedIssues,
  };
}

// Fetch one issue with the fields the triage needs. Returns
// { ok: true, issue } or { ok: false, error }.
export async function fetchIssueByKey(issueKey) {
  if (!isValidIssueKey(issueKey)) {
    return { ok: false, error: `Invalid issue key: ${issueKey}. Expected a key like PROJ-123.` };
  }
  const key = normalizeIssueKey(issueKey);
  const fields = 'summary,description,issuetype,status,priority,labels,assignee,reporter,project,issuelinks,created,updated,duedate';
  const result = await requestJiraJson(route`/rest/api/3/issue/${key}?fields=${fields}`);
  if (!result.ok) {
    return { ok: false, error: `Could not read issue ${key}: ${result.message}` };
  }
  return { ok: true, issue: normalizeIssue(result.data) };
}

// Fetch the issue plus the context a triage decision needs:
//   - linked issues (already on the issue itself)
//   - the 20 most recently updated issues in the same project
//   - the labels actually used on those recent issues
//   - who recently handled issues similar to this one
// Returns { ok: true, related } or { ok: false, error }.
export async function fetchRelatedByKey(issueKey) {
  const issueResult = await fetchIssueByKey(issueKey);
  if (!issueResult.ok) {
    return issueResult;
  }
  const issue = issueResult.issue;
  if (!issue.projectKey || !PROJECT_KEY_PATTERN.test(issue.projectKey)) {
    return { ok: false, error: `Issue ${issue.key} has no usable project key.` };
  }
  const jql = `project = ${issue.projectKey} ORDER BY updated DESC`;
  const fields = 'key,summary,issuetype,status,priority,labels,assignee,updated';
  const result = await requestJiraJson(route`/rest/api/3/search/jql?jql=${jql}&maxResults=20&fields=${fields}`);
  if (!result.ok) {
    return { ok: false, error: `Could not search recent issues in project ${issue.projectKey}: ${result.message}` };
  }
  const recentIssues = (result.data.issues || []).map((raw) => normalizeIssue(raw));

  // Labels that exist in this project, taken from real issues, most used first.
  // A suggested label must come from this list, never from thin air.
  const labelCounts = new Map();
  recentIssues.forEach((recent) => {
    recent.labels.forEach((label) => {
      labelCounts.set(label, (labelCounts.get(label) || 0) + 1);
    });
  });
  const projectLabels = [...labelCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([label]) => label);

  // Who recently handled a similar issue? Scoring lives in triage-core.js
  // (rankAssignees) so it is unit-testable; see its comment for the limits
  // of this signal.
  const assigneeCandidates = rankAssignees(issue, recentIssues);

  return {
    ok: true,
    related: {
      issue,
      recentIssues: recentIssues.map((recent) => ({
        key: recent.key,
        summary: truncate(recent.summary, 200),
        type: recent.type,
        status: recent.status,
        priority: recent.priority,
        labels: recent.labels,
        assignee: recent.assignee,
        updated: recent.updated,
      })),
      projectLabels,
      assigneeCandidates,
    },
  };
}

// Build the four-item triage suggestion for an issue. This is pure logic over
// data already fetched, so the panel, the agent and MCP clients all get the
// same answer for the same issue. Returns { ok: true, suggestion } or
// { ok: false, error }.
export async function suggestTriageForKey(issueKey) {
  const relatedResult = await fetchRelatedByKey(issueKey);
  if (!relatedResult.ok) {
    return relatedResult;
  }
  const { issue, projectLabels, assigneeCandidates } = relatedResult.related;

  // --- 1. Priority: pure scoring in triage-core.js (scorePriority). ---
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const { priority, textSignals, dueSignal, dueDateEvidence, openBlockingLinks } =
    scorePriority(issue, todayUtc);
  const matchedSignals = dueSignal ? [...textSignals, dueSignal] : textSignals;
  let priorityReason;
  if (matchedSignals.length > 0) {
    priorityReason = `Priority ${priority}: ${matchedSignals.join('; ')}.`;
  } else {
    priorityReason = `Priority ${priority}: no urgency signals in the summary or description, no blocking links, and the issue type is ${issue.type || 'unknown'} — routine work.`;
  }

  // --- 2. Labels: only labels already used in this project, matched ---
  // --- against the issue text, excluding labels already on the issue. ---
  const labels = suggestLabels(issue, projectLabels);
  const labelsReason = labels.length > 0
    ? `Labels ${labels.join(', ')}: each is already used on issues in project ${issue.projectKey} and matches words in this issue's summary or description.`
    : `No labels suggested: none of the labels used in project ${issue.projectKey} matches this issue's text, and inventing a label would be worse than leaving labels unchanged.`;

  // --- 3. Assignee: the top candidate from recent similar work, or nobody. ---
  // The reason states the actual basis: same-type precedent, label-word
  // matches, or both. It must not claim same-type precedent when the score
  // came only from label matches on other issue types.
  let assignee;
  if (assigneeCandidates.length > 0) {
    const best = assigneeCandidates[0];
    const basis = [];
    if (best.sameTypeCount > 0) {
      basis.push(`assignee of ${best.sameTypeCount} recent ${issue.type || ''} issue(s)`);
    }
    if (best.labelMatchCount > 0) {
      basis.push(`${best.labelMatchCount} label-word match(es) with this issue's text`);
    }
    assignee = {
      accountId: best.accountId,
      displayName: best.displayName,
      reason: `Suggested owner ${best.displayName}: ${basis.join('; ')} in project ${issue.projectKey}, most recently ${best.lastHandledKey}.`,
    };
  } else {
    assignee = {
      accountId: null,
      displayName: '无人选',
      reason: `No owner suggested: nobody in project ${issue.projectKey} was the assignee of a recent similar issue (checked the 20 most recently updated issues), so there is no evidence-based owner to name.`,
    };
  }

  // --- 4. Confidence: count independent signals. The due date is its own
  // evidence line and is never counted as a text signal. ---
  const evidence = [];
  if (textSignals.length > 0) {
    evidence.push(`Issue text and type: ${textSignals.join('; ')}`);
  }
  if (openBlockingLinks.length > 0) {
    evidence.push(`Linked issues: ${openBlockingLinks.map((linked) => `${linked.key} (${linked.priority}, ${linked.status})`).join(', ')}`);
  }
  if (labels.length > 0) {
    evidence.push(`Project labels in use: ${labels.join(', ')}`);
  }
  if (dueDateEvidence) {
    evidence.push(dueDateEvidence);
  }
  if (assigneeCandidates.length > 0) {
    evidence.push(`Recent-assignee precedent: ${assigneeCandidates[0].displayName} handled ${assigneeCandidates[0].handledCount} recent similar issue(s)`);
  }
  if (issue.description) {
    evidence.push(`Description present (${issue.description.length} characters)`);
  } else {
    evidence.push('Description is empty');
  }
  const signalCount = (textSignals.length > 0 ? 1 : 0)
    + (openBlockingLinks.length > 0 ? 1 : 0)
    + (labels.length > 0 ? 1 : 0)
    + (assigneeCandidates.length > 0 ? 1 : 0);
  const confidence = signalCount >= 3 ? '高' : signalCount >= 1 ? '中' : '低';

  return {
    ok: true,
    suggestion: {
      issueKey: issue.key,
      summary: issue.summary,
      currentPriority: issue.priority,
      currentLabels: issue.labels,
      currentAssignee: issue.assignee,
      priority: { value: priority, reason: priorityReason },
      labels: { values: labels, reason: labelsReason },
      assignee,
      confidence: { level: confidence, evidence },
    },
  };
}

// Apply a triage suggestion to an issue: set priority, labels and assignee.
// Only the fields actually passed are written; a missing field is left alone.
// After the write, the issue is read back so the caller can verify the new
// state matches the suggestion. Returns { ok: true, applied, verified } or
// { ok: false, error }.
export async function applyTriageToIssue(issueKey, changes) {
  if (!isValidIssueKey(issueKey)) {
    return { ok: false, error: `Invalid issue key: ${issueKey}. Expected a key like PROJ-123.` };
  }
  const key = normalizeIssueKey(issueKey);
  const fields = {};
  const applied = {};

  if (changes.priority) {
    if (!PRIORITIES.includes(changes.priority)) {
      return { ok: false, error: `Invalid priority "${changes.priority}". Use one of: ${PRIORITIES.join(', ')}.` };
    }
    fields.priority = { name: changes.priority };
    applied.priority = changes.priority;
  }
  if (Array.isArray(changes.labels) && changes.labels.length > 0) {
    // Jira replaces the whole label list on write. Merge with the labels
    // already on the issue so applying a suggestion never silently deletes
    // labels a human put there.
    const current = await fetchIssueByKey(key);
    if (!current.ok) {
      return { ok: false, error: `Could not read issue ${key} before applying labels: ${current.error}` };
    }
    const cleanLabels = [...new Set([
      ...current.issue.labels,
      ...changes.labels.map((label) => String(label).trim()).filter(Boolean),
    ])];
    fields.labels = cleanLabels;
    applied.labels = cleanLabels;
  }
  if (changes.assigneeAccountId) {
    fields.assignee = { accountId: String(changes.assigneeAccountId).trim() };
    applied.assigneeAccountId = fields.assignee.accountId;
  }
  if (Object.keys(fields).length === 0) {
    return { ok: false, error: 'Nothing to apply: no priority, labels or assignee were provided.' };
  }

  const updateResult = await requestJiraJson(route`/rest/api/3/issue/${key}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!updateResult.ok) {
    return { ok: false, error: `Could not update issue ${key}: ${updateResult.message}` };
  }

  // Read the issue back and confirm the write landed.
  const readBack = await fetchIssueByKey(key);
  if (!readBack.ok) {
    return { ok: false, error: `Update succeeded but the issue could not be read back: ${readBack.error}` };
  }
  const verified = {
    priority: readBack.issue.priority,
    labels: readBack.issue.labels,
    assignee: readBack.issue.assignee,
  };
  return { ok: true, applied, verified, issueKey: key };
}
