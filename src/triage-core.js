// Pure triage scoring logic, split out of triage.js so it can be unit
// tested with plain `node --test` (triage.js imports @forge/api, which only
// exists inside Forge). No I/O here: callers fetch issue data and pass it in.
//
// Weight provenance (2026-12-15 deep calibration, see
// ../DEEP-CALIBRATION-20261215.md): the point values below are hand-set
// product judgments, NOT fitted to data. The only labeled set available
// (56 demo-site seed issues) cannot validate them: 54/56 were overdue, the
// old overdue term (+2 from a Medium base) saturated the scale, and the
// seed priorities are majority-Medium defaults. What the data did prove is
// structural: with overdue +2, every overdue issue lands on Highest no
// matter what its text says. The stale-overdue decay below fixes that
// saturation; it is not a claim that the remaining weights are calibrated.

// Jira priority names, ordered from lowest to highest. The suggestion score
// is an index into this list, so the mapping is explicit and auditable.
export const PRIORITIES = ['Lowest', 'Low', 'Medium', 'High', 'Highest'];

// Words that signal urgency in the summary or description:
// [pattern, points, label shown in the reason].
export const URGENCY_SIGNALS = [
  [/\bcrash(es|ed|ing)?\b/i, 2, 'crash'],
  [/崩溃/, 2, '崩溃'],
  [/\bdown\b/i, 2, 'down'],
  [/宕机/, 2, '宕机'],
  [/data loss/i, 2, 'data loss'],
  [/数据丢失/, 2, '数据丢失'],
  [/security/i, 2, 'security'],
  [/安全漏洞/, 2, '安全漏洞'],
  [/\bblocked\b/i, 2, 'blocked'],
  [/阻塞/, 2, '阻塞'],
  [/cannot log ?in/i, 2, 'cannot log in'],
  [/无法登录/, 2, '无法登录'],
  [/production/i, 1, 'production'],
  [/生产环境/, 1, '生产环境'],
  [/\berror\b/i, 1, 'error'],
  [/错误/, 1, '错误'],
  [/\bfail(ed|ure|ing)?\b/i, 1, 'fail'],
  [/失败/, 1, '失败'],
  [/\bbroken\b/i, 1, 'broken'],
  [/损坏/, 1, '损坏'],
  [/\burgent\b/i, 1, 'urgent'],
  [/紧急/, 1, '紧急'],
  [/\btypo\b/i, -1, 'typo'],
  [/错别字/, -1, '错别字'],
  [/cosmetic/i, -1, 'cosmetic'],
  [/样式/, -1, '样式'],
  [/\bdocs?\b/i, -1, 'docs'],
  [/文档/, -1, '文档'],
  [/refactor/i, -1, 'refactor'],
  [/重构/, -1, '重构'],
];

// An issue overdue by more than this many days is treated as stale backlog,
// not as today's fire: it gets +1 instead of +2 so its text can still move
// the suggestion. 90 days is a product judgment, not a fitted parameter.
export const STALE_OVERDUE_DAYS = 90;

// Split text into lowercase word tokens for label matching.
export function tokenize(text) {
  return text.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean);
}

// Score the priority suggestion for one issue.
// issue: { summary, description, type, duedate, linkedIssues }
// todayUtcMs: milliseconds at UTC midnight today (injected for testing).
// Returns { priority, score, textSignals, dueSignal, dueDateEvidence,
//           openBlockingLinks } where textSignals excludes the due-date
// term, so confidence evidence never mislabels a due date as a text signal.
export function scorePriority(issue, todayUtcMs) {
  const searchableText = `${issue.summary}\n${issue.description}`;
  const textSignals = [];
  let score = 2; // start at Medium
  URGENCY_SIGNALS.forEach(([pattern, points, label]) => {
    if (pattern.test(searchableText)) {
      score += points;
      textSignals.push(label);
    }
  });
  if (issue.type === 'Bug') {
    score += 1;
    textSignals.push('type is Bug');
  }
  const openBlockingLinks = (issue.linkedIssues || []).filter(
    (linked) => linked.status !== 'Done' && (linked.priority === 'Highest' || linked.priority === 'High'),
  );
  if (openBlockingLinks.length > 0) {
    score += 1;
    textSignals.push(`linked to ${openBlockingLinks.map((linked) => linked.key).join(', ')} (${openBlockingLinks[0].priority}, open)`);
  }

  let dueSignal = '';
  let dueDateEvidence = '';
  if (issue.duedate) {
    const due = new Date(`${issue.duedate}T00:00:00Z`);
    const daysOverdue = Math.floor((todayUtcMs - due.getTime()) / 86400000);
    if (daysOverdue > STALE_OVERDUE_DAYS) {
      score += 1;
      dueSignal = `overdue by ${daysOverdue} day(s) (due ${issue.duedate}; stale backlog, +1 not +2)`;
      dueDateEvidence = `Due date ${issue.duedate}: overdue by ${daysOverdue} day(s), stale`;
    } else if (daysOverdue > 0) {
      score += 2;
      dueSignal = `overdue by ${daysOverdue} day(s) (due ${issue.duedate})`;
      dueDateEvidence = `Due date ${issue.duedate}: overdue by ${daysOverdue} day(s)`;
    } else if (daysOverdue >= -3) {
      score += 1;
      dueSignal = `due soon (${issue.duedate})`;
      dueDateEvidence = `Due date ${issue.duedate}: due within 3 days`;
    } else {
      dueDateEvidence = `Due date ${issue.duedate}: not due soon`;
    }
  }
  if (!issue.description && (issue.linkedIssues || []).length === 0 && issue.type === 'Task') {
    score -= 1;
    textSignals.push('no description and no linked issues');
  }
  const clampedScore = Math.max(0, Math.min(4, score));
  return {
    priority: PRIORITIES[clampedScore],
    score: clampedScore,
    textSignals,
    dueSignal,
    dueDateEvidence,
    openBlockingLinks,
  };
}

// Suggest up to three labels already used in the project that match the
// issue text. Labels already on the issue are excluded: applying a
// suggestion replaces the label list, so re-suggesting existing labels
// would silently drop every existing label not in the top three.
// Matching is token-based only. The old raw-substring bonus matched label
// "bug" inside "debug" and label "latest" for the word "test".
export function suggestLabels(issue, projectLabels) {
  const searchableText = `${issue.summary}\n${issue.description}`;
  const issueTokens = new Set(tokenize(searchableText));
  const alreadyOnIssue = new Set((issue.labels || []).map((label) => label.toLowerCase()));
  return projectLabels
    .filter((label) => !alreadyOnIssue.has(label.toLowerCase()))
    .map((label) => {
      const labelLower = label.toLowerCase();
      const segments = labelLower.split(/[-_]+/).filter(Boolean);
      let labelScore = 0;
      if (issueTokens.has(labelLower)) {
        labelScore += 2;
      }
      segments.forEach((segment) => {
        if (segment.length > 3 && issueTokens.has(segment)) {
          labelScore += 1;
        }
      });
      return { label, score: labelScore };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((entry) => entry.label);
}

// Rank owner candidates from recent issues. Same type scores 2, a label
// word appearing in the target text scores 1 per label. This is a weak
// signal by construction: it measures who was recently assigned similar-
// type work, not who is right for this issue. sameTypeCount is tracked
// separately so the reason text can state the actual basis instead of
// claiming same-type precedent when the score came from label matches.
export function rankAssignees(issue, recentIssues) {
  const targetWords = new Set(tokenize(`${issue.summary} ${issue.description}`));
  const candidateScores = new Map();
  recentIssues.forEach((recent) => {
    if (!recent.assignee || recent.key === issue.key) {
      return;
    }
    let score = 0;
    let sameType = false;
    if (recent.type && recent.type === issue.type) {
      score += 2;
      sameType = true;
    }
    let labelMatches = 0;
    (recent.labels || []).forEach((label) => {
      if (targetWords.has(label.toLowerCase())) {
        score += 1;
        labelMatches += 1;
      }
    });
    if (score === 0) {
      return;
    }
    const existing = candidateScores.get(recent.assignee.accountId) || {
      accountId: recent.assignee.accountId,
      displayName: recent.assignee.displayName,
      score: 0,
      handledCount: 0,
      sameTypeCount: 0,
      labelMatchCount: 0,
      lastHandledKey: recent.key,
      lastHandledAt: recent.updated,
    };
    existing.score += score;
    existing.handledCount += 1;
    if (sameType) {
      existing.sameTypeCount += 1;
    }
    existing.labelMatchCount += labelMatches;
    if (recent.updated > existing.lastHandledAt) {
      existing.lastHandledAt = recent.updated;
      existing.lastHandledKey = recent.key;
    }
    candidateScores.set(recent.assignee.accountId, existing);
  });
  return [...candidateScores.values()]
    .sort((a, b) => b.score - a.score || b.lastHandledAt.localeCompare(a.lastHandledAt));
}
