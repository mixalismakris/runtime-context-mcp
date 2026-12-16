import api, { route } from '@forge/api';

// ---------------------------------------------------------------------------
// Response contract (every tool):
//   { summary, items, truncated, total_matched, narrowing_hints, generated_at }
// summary is always present and size-independent; items holds at most `limit`
// entries; truncated tells the agent it is looking at a sample.
// ---------------------------------------------------------------------------

const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;

// ---------- input validation (inputs are LLM-extracted, never trust them) ----

const PROJECT_RE = /^[A-Z][A-Z0-9_]{0,19}$/;
const ISSUE_RE = /^[A-Z][A-Z0-9_]{0,19}-\d{1,9}$/;

class InputError extends Error {}

// An expected failure that carries its own advice for the agent: `message`
// becomes `error` (what was wrong) and `hint` says what to try next.
// `code` is the only part that is logged: messages can contain names or Jira data.
class ToolError extends Error {
  constructor(message, hint, code = 'tool_error') {
    super(message);
    this.hint = hint;
    this.code = code;
  }
}

// An unexpected Jira answer (401, 403, 429, 5xx). Again, only `code` is logged.
class JiraError extends Error {
  constructor(status, text) {
    super(`Jira ${status}: ${text.slice(0, 300)}`);
    this.code = `jira_${status}`;
  }
}

function projectKey(v) {
  const p = String(v ?? '').trim().toUpperCase();
  if (!PROJECT_RE.test(p)) throw new InputError(`Invalid project key "${v}". Expected something like PLAT.`);
  return p;
}

function issueKey(v) {
  const k = String(v ?? '').trim().toUpperCase();
  if (!ISSUE_RE.test(k)) throw new InputError(`Invalid issue key "${v}". Expected something like PLAT-123.`);
  return k;
}

function int(v, def, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

const jqlString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// ---------- Jira helpers ------------------------------------------------------

// "Does not exist" and "you may not see it" deliberately share one message, so that the
// answer never reveals that a hidden project or issue exists.
const unknownProject = (key) => new ToolError(
  `You don't have access to project ${key}.`,
  'The project may also not exist. Check the project key: it is the part before the dash in an issue key (PLAT in PLAT-123), not the project name. If it is correct, ask a Jira admin for the Browse Projects permission.',
  'project_no_access'
);
const unknownIssue = (key) => new ToolError(
  `Issue "${key}" was not found, or you have no access to it.`,
  'Check the issue key for typos; the issue may also have been deleted. Call get-recent-activity or find-stalled-work on the project to find valid keys.',
  'issue_not_found_or_no_access'
);

// Turns a failed Jira response into an Error the agent can act on.
// `notFound` is the error to use for a 404, because only the caller knows which
// project or issue it asked for.
async function jiraError(res, notFound) {
  const text = await res.text();
  if (res.status === 404 && notFound) return notFound;
  if (res.status !== 400 && res.status !== 404) return new JiraError(res.status, text);

  // Jira normally sends { errorMessages: [...], errors: { field: message } }.
  let reasons = [];
  try {
    const body = JSON.parse(text);
    reasons = [...(body.errorMessages || []), ...Object.values(body.errors || {})];
  } catch {
    // Not JSON (for example an HTML error page): use the generic wording below.
  }
  const reason = clip(reasons.join(' '), 300) || 'no reason given';
  return new ToolError(
    `Jira rejected the request (${res.status === 404 ? 'not found' : 'bad request'}): ${reason}`,
    'Check the inputs against the reason in `error`, correct them and call again. Retrying with the same inputs will not help.',
    `jira_${res.status}`
  );
}

// Same idea for the two endpoints that take JQL, where a 400 means the query is invalid.
async function jqlPost(r, body) {
  try {
    return await jiraPost(r, body);
  } catch (e) {
    if (!(e instanceof ToolError)) throw e;
    throw new ToolError(
      `Invalid JQL. ${e.message}. Query: ${body.jql}`,
      'The tool builds this query from your inputs. Check `project` (and `assignee`, if you set it), correct the value named in `error` and call again.',
      'invalid_jql'
    );
  }
}

async function jiraGet(r, notFound) {
  const res = await api.asApp().requestJira(r, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw await jiraError(res, notFound);
  return res.json();
}

async function jiraPost(r, body) {
  const res = await api.asApp().requestJira(r, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await jiraError(res);
  return res.json();
}

// Approximate count (bounded JQL only). May lag a few seconds behind real time.
async function count(jql) {
  const data = await jqlPost(route`/rest/api/3/search/approximate-count`, { jql });
  return data.count ?? 0;
}

// Enhanced JQL search, token-paginated. Stops at `max` issues.
async function search(jql, fields, max) {
  const issues = [];
  let nextPageToken;
  while (issues.length < max) {
    const body = { jql, fields, maxResults: Math.min(100, max - issues.length) };
    if (nextPageToken) body.nextPageToken = nextPageToken;
    const data = await jqlPost(route`/rest/api/3/search/jql`, body);
    issues.push(...(data.issues || []));
    nextPageToken = data.nextPageToken;
    if (!nextPageToken || !(data.issues || []).length) break;
  }
  return issues.slice(0, max);
}

// ---------- access check ---------------------------------------------------------
// All reads run as the app (asApp), which can see more than the person calling the tool.
// So before returning anything we ask Jira whether the CALLER may browse it.
// asUser() would be simpler, but Atlassian documents it as unreliable for external MCP
// clients, and permissions/check with asApp() is refused for Forge apps (403).

const MAX_PARALLEL_CHECKS = 5;
const ISSUE_CHECK_TIMEOUT_MS = 3000; // 6 batches at most, so this stays below Forge's function limit

// The caller comes only from the context Forge passes as the second argument. The payload
// is filled in by an LLM, so an account ID found there must never be trusted.
function callerId(context) {
  const accountId = context?.principal?.accountId;
  if (typeof accountId !== 'string' || !accountId) {
    throw new ToolError(
      'Could not identify the Jira user making this call, so access cannot be checked. Nothing was read.',
      'Reconnect the MCP client and sign in with an Atlassian account, then call again.',
      'caller_missing'
    );
  }
  return accountId;
}

// Asks Jira whether the caller can browse one project or issue. Returns the caller's user
// object if so, otherwise null. Access is granted ONLY by a 200 that lists this exact account:
//   200 without the account -> no access
//   400 -> Jira does not know the account; 404 -> no such project or issue
//   anything else -> we cannot tell: throws, and the caller of this function decides
async function browsingUser(path, accountId) {
  let status;
  try {
    const res = await api.asApp().requestJira(path, { headers: { Accept: 'application/json' } });
    status = res.status;
    if (status === 400 || status === 404) return null;
    if (status === 200) {
      const users = await res.json();
      if (Array.isArray(users)) return users.find((u) => u.accountId === accountId) ?? null;
    }
  } catch {
    // Network failure or unreadable body: handled below like any other unclear answer.
  }
  throw new ToolError(
    `Could not verify your access in Jira (${status ? `status ${status}` : 'no response'}), so no data is returned.`,
    status === 429 ? 'Jira is rate limiting. Wait a minute and call again, with a smaller `limit` if possible.' : 'Wait a moment and call again.',
    `access_check_failed_${status ?? 'no_response'}`
  );
}

const browseProject = (accountId, key) =>
  browsingUser(route`/rest/api/3/user/viewissue/search?accountId=${accountId}&projectKey=${key}`, accountId);
const browseIssue = (accountId, key) =>
  browsingUser(route`/rest/api/3/user/viewissue/search?accountId=${accountId}&issueKey=${key}`, accountId);

// Project gate. Must be the first Jira call of every project tool, because it also protects
// the totals. Returns what the rest of the tool needs to know about the caller.
async function requireProject(context, key) {
  const accountId = callerId(context);
  const user = await browseProject(accountId, key);
  if (!user) throw unknownProject(key);
  return { accountId, name: user.displayName || 'caller' };
}

// True only if Jira clearly confirms that the caller may browse this issue. An unclear
// answer (timeout, 5xx, unexpected shape) counts as "no", so one slow or failing check
// hides one issue instead of refusing the whole tool call.
async function canBrowseIssue(accountId, key) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new ToolError('Access check timed out.', 'Call again.', 'access_check_timeout')),
      ISSUE_CHECK_TIMEOUT_MS
    );
  });
  try {
    return Boolean(await Promise.race([browseIssue(accountId, key), timeout]));
  } catch (e) {
    console.warn(`issue hidden: ${e.code ?? e.name}`); // no issue key, no message
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Keeps only the issues the caller may browse (issue security can hide single issues in a
// project they can otherwise see). Runs in batches, so at most 5 checks are in flight.
async function visibleIssues(accountId, issues) {
  const visible = [];
  for (let i = 0; i < issues.length; i += MAX_PARALLEL_CHECKS) {
    const batch = issues.slice(i, i + MAX_PARALLEL_CHECKS);
    const allowed = await Promise.all(batch.map((issue) => canBrowseIssue(accountId, issue.key)));
    visible.push(...batch.filter((_, n) => allowed[n]));
  }
  return visible;
}

// ---------- assignee filter -----------------------------------------------------

// Jira's user search matches the START of display names and email addresses and only
// returns active users. Customer (service desk portal) accounts cannot be assignees.
async function findUsers(query) {
  const users = await jiraGet(route`/rest/api/3/user/search?query=${query}&maxResults=50`);
  return users.filter((u) => u.accountType !== 'customer');
}

const MAX_CANDIDATES = 10;
function candidateList(users) {
  const names = users.slice(0, MAX_CANDIDATES).map((u) => `"${u.displayName}"`).join(', ');
  return users.length > MAX_CANDIDATES ? `${names} and more` : names;
}

// Turns the optional `assignee` input into a JQL clause, because JQL on Jira Cloud needs
// an accountId, not a name. Returns { label, clause }: `label` is echoed in the summary
// (null = no filter) and `clause` is appended to the JQL ('' = no filter).
async function assigneeFilter(v) {
  const name = String(v ?? '').trim();
  if (!name) return { label: null, clause: '' };
  if (name.toLowerCase() === 'unassigned') return { label: 'unassigned', clause: ' AND assignee IS EMPTY' };

  const users = await findUsers(name);
  // A full-name match wins over longer names that merely start with the same text,
  // otherwise "Jennifer Evans" could never be selected next to "Jennifer Evanson".
  const exact = users.filter((u) => (u.displayName || '').toLowerCase() === name.toLowerCase());
  const matches = exact.length ? exact : users;

  if (matches.length === 1) {
    const [user] = matches;
    return { label: user.displayName, clause: ` AND assignee = ${jqlString(user.accountId)}` };
  }

  if (matches.length > 1) {
    throw new ToolError(
      `Assignee "${name}" matches several users: ${candidateList(matches)}.`,
      'Call again with the exact full display name of one candidate. If the names are identical, use the email address instead.',
      'assignee_ambiguous'
    );
  }

  // Nobody matched. Search again by first word, so a misspelt surname still gets suggestions.
  const firstWord = name.split(/\s+/)[0];
  const similar = firstWord === name ? [] : await findUsers(firstWord);
  throw new ToolError(
    `No active Jira user matches assignee "${name}".${similar.length ? ` Similar users: ${candidateList(similar)}.` : ' No similar users found.'}`,
    similar.length
      ? 'Call again with the exact display name of one of the similar users, or "unassigned", or omit `assignee`.'
      : 'Check the spelling and start with the first name, use "unassigned", or omit `assignee` to see who holds the work.',
    'assignee_not_found'
  );
}

// Bulk changelogs for many issues. Returns Map<issueId, histories[]> (oldest first).
// Dedupes by history id (known duplicate bug in bulkfetch pagination).
async function bulkChangelogs(issueIds, fieldIds) {
  const out = new Map();
  for (let i = 0; i < issueIds.length; i += 100) {
    const chunk = issueIds.slice(i, i + 100);
    let nextPageToken;
    for (let page = 0; page < 20; page++) {
      const body = { issueIdsOrKeys: chunk, maxResults: 1000 };
      if (fieldIds) body.fieldIds = fieldIds;
      if (nextPageToken) body.nextPageToken = nextPageToken;
      const data = await jiraPost(route`/rest/api/3/changelog/bulkfetch`, body);
      for (const log of data.issueChangeLogs || []) {
        const id = String(log.issueId);
        if (!out.has(id)) out.set(id, new Map());
        for (const h of log.changeHistories || []) out.get(id).set(String(h.id), h);
      }
      nextPageToken = data.nextPageToken;
      if (!nextPageToken) break;
    }
  }
  const sorted = new Map();
  for (const [id, hs] of out) {
    sorted.set(id, [...hs.values()].sort((a, b) => toMs(a.created) - toMs(b.created)));
  }
  return sorted;
}

// ---------- formatting --------------------------------------------------------

// Changelog timestamps come with the author's offset ("...-0400") or as epoch ms.
function toMs(t) {
  const ms = typeof t === 'number' ? t : Date.parse(t);
  return Number.isFinite(ms) ? ms : NaN;
}
const iso = (t) => {
  const ms = toMs(t);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
function human(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const d = Math.floor(ms / DAY);
  const h = Math.floor((ms % DAY) / HOUR);
  if (d > 0) return `${d}d ${h}h`;
  const m = Math.floor((ms % HOUR) / 60000);
  return `${h}h ${m}m`;
}
const days1 = (ms) => Math.round((ms / DAY) * 10) / 10;

// `hidden` = issues removed by the access check. They are not "truncated": narrowing the
// query would not bring them back.
function contract({ summary, items, total, hints, hidden = 0 }) {
  const truncated = total > items.length + hidden;
  return {
    summary,
    items,
    truncated,
    total_matched: total,
    narrowing_hints: truncated ? hints : [],
    generated_at: new Date().toISOString(),
  };
}

// What may be logged about the inputs. `assignee` is a person's name or email address, so
// only the fact that a filter was used is recorded.
function loggable(input) {
  const { assignee, ...rest } = input;
  return JSON.stringify(assignee ? { ...rest, assignee: '(set)' } : rest);
}

// Wraps a handler. `parse` validates the raw payload, `run` does the work with the clean
// input. Forge calls every function with (payload, context).
// Logs hold the tool name, the validated inputs and an error code. Never log `e.message`:
// it can contain names, account IDs or Jira data.
const tool = (name, parse, run) => async (payload, context) => {
  try {
    const input = parse(payload || {});
    console.log(`${name} ${loggable(input)}`);
    return await run(input, context);
  } catch (e) {
    if (e instanceof InputError) {
      console.warn(`${name} failed: invalid_input`);
      return { error: e.message, hint: 'Fix the input and call again.' };
    }
    if (e instanceof ToolError) {
      console.warn(`${name} failed: ${e.code}`);
      return { error: e.message, hint: e.hint };
    }
    // Unexpected: keep the code locations for debugging, but not the message.
    const frames = String(e.stack || '').split('\n').filter((line) => /^\s+at /.test(line)).slice(0, 5).join('\n');
    console.error(`${name} failed: ${e.code ?? e.name}\n${frames}`);
    return { error: e.message, hint: 'Jira request failed; try a smaller window or retry.' };
  }
};

// Plain text out of an Atlassian Document Format comment body.
function adfText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') return node.text || '';
  const inner = (node.content || []).map(adfText).join(node.type === 'doc' ? '\n' : '');
  return node.type === 'paragraph' ? `${inner} ` : inner;
}
const clip = (s, n) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// ===========================================================================
// 1. summarize-change-volume — numbers only
// ===========================================================================

export const summarizeChangeVolume = tool('summarize-change-volume', (p) => ({
  project: projectKey(p.project),
  days: int(p.days, 7, 1, 90),
}), async ({ project, days }, context) => {
  const caller = await requireProject(context, project);
  const P = `project = ${jqlString(project)}`;
  const W = `-${days}d`;

  // Distinct status names used in the project.
  const types = await jiraGet(route`/rest/api/3/project/${project}/statuses`, unknownProject(project));
  const statuses = [...new Set(types.flatMap((t) => (t.statuses || []).map((s) => s.name)))].slice(0, 15);

  const [created, updated, resolved, statusChanged, assigneeChanged, openNow, inProgressNow, ...movedInto] =
    await Promise.all([
      count(`${P} AND created >= ${W}`),
      count(`${P} AND updated >= ${W}`),
      count(`${P} AND resolved >= ${W}`),
      count(`${P} AND status CHANGED AFTER ${W}`),
      count(`${P} AND assignee CHANGED AFTER ${W}`),
      count(`${P} AND statusCategory != Done`),
      count(`${P} AND statusCategory = "In Progress"`),
      ...statuses.map((s) => count(`${P} AND status CHANGED TO ${jqlString(s)} AFTER ${W}`)),
    ]);

  const moved_into_status = Object.fromEntries(
    statuses.map((s, i) => [s, movedInto[i]]).filter(([, n]) => n > 0)
  );

  return contract({
    summary: {
      project,
      window_days: days,
      issues_created: created,
      issues_updated: updated,
      issues_resolved: resolved,
      issues_with_status_change: statusChanged,
      issues_reassigned: assigneeChanged,
      issues_moved_into_status: moved_into_status,
      open_now: openNow,
      in_progress_now: inProgressNow,
      note: 'Counts are issues, not events. Approximate counts can lag a few seconds behind live data.',
      access_check: `project checked for ${caller.name}`,
      hidden_items: 0, // this tool never returns single issues
    },
    items: [],
    total: 0,
    hints: [],
  });
});

// ===========================================================================
// 2. get-recent-activity — what moved in the last N hours
// ===========================================================================

const TRACKED = new Set(['status', 'assignee', 'resolution', 'priority', 'Sprint', 'IssueParentAssociation']);

export const getRecentActivity = tool('get-recent-activity', (p) => ({
  project: projectKey(p.project),
  hours: int(p.hours, 24, 1, 720),
  limit: int(p.limit, 10, 1, 25),
  assignee: p.assignee,
}), async ({ project, hours, limit, assignee: assigneeInput }, context) => {
  const caller = await requireProject(context, project);
  const assignee = await assigneeFilter(assigneeInput);
  const P = `project = ${jqlString(project)}${assignee.clause}`;
  const W = `-${hours}h`;
  const since = Date.now() - hours * HOUR;

  const [total, created, statusChanged, reassigned, found] = await Promise.all([
    count(`${P} AND updated >= ${W}`),
    count(`${P} AND created >= ${W}`),
    count(`${P} AND status CHANGED AFTER ${W}`),
    count(`${P} AND assignee CHANGED AFTER ${W}`),
    search(`${P} AND updated >= ${W} ORDER BY updated DESC`, ['summary', 'status', 'assignee', 'updated'], limit),
  ]);

  // Filter before reading changelogs, so nothing is fetched for hidden issues.
  const issues = await visibleIssues(caller.accountId, found);
  const hidden = found.length - issues.length;

  const logs = issues.length ? await bulkChangelogs(issues.map((i) => i.id)) : new Map();
  const changeTypes = {};

  const items = issues.map((i) => {
    const changes = [];
    let other = 0;
    for (const h of logs.get(String(i.id)) || []) {
      if (toMs(h.created) < since) continue;
      for (const it of h.items || []) {
        changeTypes[it.field] = (changeTypes[it.field] || 0) + 1;
        if (TRACKED.has(it.field)) {
          changes.push({
            at: iso(h.created),
            by: h.author?.displayName ?? 'unknown',
            field: it.field === 'IssueParentAssociation' ? 'parent' : it.field,
            from: it.fromString ?? null,
            to: it.toString ?? null,
          });
        } else other++;
      }
    }
    return {
      key: i.key,
      title: clip(i.fields?.summary || '', 80),
      status: i.fields?.status?.name ?? null,
      assignee: i.fields?.assignee?.displayName ?? null,
      last_updated: iso(i.fields?.updated),
      changes,
      other_field_changes: other,
    };
  });

  return contract({
    summary: {
      project,
      window_hours: hours,
      assignee_filter: assignee.label,
      issues_updated: total,
      issues_created: created,
      issues_with_status_change: statusChanged,
      issues_reassigned: reassigned,
      change_types_in_returned_items: changeTypes,
      access_check: `project + returned issues checked for ${caller.name}`,
      hidden_items: hidden,
      note: total === 0 ? `Nothing changed in this window. Try a larger \`hours\`${assignee.label ? ' or omit `assignee`' : ''}.` : undefined,
    },
    items,
    total,
    hidden,
    hints: [
      `reduce \`hours\` (currently ${hours})`,
      ...(assignee.label ? [] : ['filter by `assignee`']), // pointless advice if already filtered
      'call find-stalled-work for issues that did NOT move',
      'call get-issue-timeline on a specific key for full history',
    ],
  });
});

// ===========================================================================
// 3. find-stalled-work — in progress, status unchanged for >= minDays
// ===========================================================================

const MAX_SCAN = 300;

export const findStalledWork = tool('find-stalled-work', (p) => {
  const minDays = int(p.minDays, 5, 1, 3650);
  return {
    project: projectKey(p.project),
    minDays,
    maxDays: p.maxDays == null || p.maxDays === '' ? null : int(p.maxDays, null, minDays, 36500),
    limit: int(p.limit, 10, 1, 25),
    assignee: p.assignee,
  };
}, async ({ project, minDays, maxDays, limit, assignee: assigneeInput }, context) => {
  const caller = await requireProject(context, project);
  const assignee = await assigneeFilter(assigneeInput);
  const jql = `project = ${jqlString(project)} AND statusCategory = "In Progress"${assignee.clause}`;

  const [inProgress, candidates] = await Promise.all([
    count(jql),
    search(`${jql} ORDER BY updated ASC`, ['summary', 'status', 'assignee', 'created', 'updated'], MAX_SCAN),
  ]);

  let logs;
  try {
    logs = await bulkChangelogs(candidates.map((i) => i.id), ['status']);
  } catch (e) {
    console.warn(`find-stalled-work: fieldIds filter rejected (${e.code ?? e.name}), retrying unfiltered`);
    logs = await bulkChangelogs(candidates.map((i) => i.id));
  }

  const now = Date.now();
  const stalled = [];
  for (const i of candidates) {
    const moves = (logs.get(String(i.id)) || []).filter((h) => (h.items || []).some((it) => it.field === 'status'));
    const last = moves[moves.length - 1];
    const sinceMs = last ? toMs(last.created) : toMs(i.fields?.created);
    const stuckMs = now - sinceMs;
    const d = stuckMs / DAY;
    if (!Number.isFinite(d) || d < minDays || (maxDays != null && d > maxDays)) continue;
    const lastMove = last?.items?.find((it) => it.field === 'status');
    stalled.push({
      key: i.key,
      title: clip(i.fields?.summary || '', 80),
      status: i.fields?.status?.name ?? null,
      assignee: i.fields?.assignee?.displayName ?? 'Unassigned',
      stuck_days: days1(stuckMs),
      stuck_for: human(stuckMs),
      in_status_since: iso(sinceMs),
      entered_status_by: last ? last.author?.displayName ?? 'unknown' : 'created in this status',
      previous_status: lastMove?.fromString ?? null,
      last_any_update: iso(i.fields?.updated),
    });
  }
  stalled.sort((a, b) => b.stuck_days - a.stuck_days);

  // Every issue we are about to name is checked one by one: the returned items plus the
  // least stuck issue, which is usually outside them. The totals below are covered by the
  // project gate. `hidden` counts only missing items, not a hidden least stuck issue.
  const top = stalled.slice(0, limit);
  const least = stalled[stalled.length - 1];
  const toCheck = stalled.length > top.length ? [...top, least] : top;
  const visible = new Set(await visibleIssues(caller.accountId, toCheck));
  const items = top.filter((s) => visible.has(s));
  const hidden = top.length - items.length;

  const buckets = { '<14d': 0, '14-30d': 0, '30-90d': 0, '>90d': 0 };
  const byAssignee = {};
  for (const s of stalled) {
    const d = s.stuck_days;
    buckets[d < 14 ? '<14d' : d < 30 ? '14-30d' : d < 90 ? '30-90d' : '>90d']++;
    byAssignee[s.assignee] = (byAssignee[s.assignee] || 0) + 1;
  }

  return contract({
    summary: {
      project,
      min_days: minDays,
      max_days: maxDays,
      assignee_filter: assignee.label,
      in_progress_total: inProgress,
      scanned: candidates.length,
      scan_complete: candidates.length >= inProgress,
      stalled: stalled.length,
      note: stalled.length === 0 ? `No in-progress issue has been stuck ${minDays}${maxDays != null ? `-${maxDays}` : '+'} days. Try a lower \`minDays\` or no \`maxDays\`${assignee.label ? ', or omit `assignee`' : ''}.` : undefined,
      stalled_by_age: buckets,
      stalled_by_assignee: byAssignee,
      // Shortest stall in the full result. Not "recent" unless stuck_days is small. The key is
      // null if the caller may not see that issue, or if its access check was unclear.
      least_stuck: least
        ? { key: visible.has(least) ? least.key : null, stuck_days: least.stuck_days }
        : null,
      access_check: `project + returned issues checked for ${caller.name}`,
      hidden_items: hidden,
    },
    items,
    total: stalled.length,
    hidden,
    hints: [
      maxDays == null ? 'set `maxDays` (e.g. 30) to focus on recently stalled work' : `lower \`maxDays\` (currently ${maxDays})`,
      `raise \`minDays\` (currently ${minDays})`,
      ...(assignee.label ? [] : ['filter by `assignee`']), // pointless advice if already filtered
      'call get-issue-timeline on a key to see where it got stuck',
    ],
  });
});

// ===========================================================================
// 4. get-issue-timeline — one issue, durations per status
// ===========================================================================

export const getIssueTimeline = tool('get-issue-timeline', (p) => ({
  issueKey: issueKey(p.issueKey),
  maxComments: int(p.maxComments, 5, 0, 20),
}), async ({ issueKey: key, maxComments }, context) => {
  // Same error as for a missing issue, so a hidden issue is not revealed.
  const caller = await browseIssue(callerId(context), key);
  if (!caller) throw unknownIssue(key);

  const [issue, comments] = await Promise.all([
    jiraGet(route`/rest/api/3/issue/${key}?fields=summary,status,assignee,created`, unknownIssue(key)),
    maxComments
      ? jiraGet(route`/rest/api/3/issue/${key}/comment?orderBy=-created&maxResults=${maxComments}`, unknownIssue(key))
      : Promise.resolve({ comments: [], total: 0 }),
  ]);

  // Full changelog, offset-paginated, oldest first.
  const histories = [];
  for (let startAt = 0, page = 0; page < 10; page++) {
    const data = await jiraGet(route`/rest/api/3/issue/${key}/changelog?startAt=${startAt}&maxResults=100`, unknownIssue(key));
    histories.push(...(data.values || []));
    if (data.isLast !== false || !(data.values || []).length) break;
    startAt += data.values.length;
  }
  histories.sort((a, b) => toMs(a.created) - toMs(b.created));

  const createdMs = toMs(issue.fields?.created);
  const currentStatus = issue.fields?.status?.name ?? null;
  const now = Date.now();

  const events = [{ at: iso(createdMs), type: 'created', by: null, detail: null }];
  const transitions = [];
  for (const h of histories) {
    for (const it of h.items || []) {
      const by = h.author?.displayName ?? 'unknown';
      if (it.field === 'status') {
        transitions.push({ ms: toMs(h.created), from: it.fromString, to: it.toString, by });
        events.push({ at: iso(h.created), type: 'status', by, detail: `${it.fromString} → ${it.toString}` });
      } else if (it.field === 'assignee') {
        events.push({ at: iso(h.created), type: 'assignee', by, detail: `${it.fromString ?? 'Unassigned'} → ${it.toString ?? 'Unassigned'}` });
      } else if (it.field === 'IssueParentAssociation') {
        events.push({ at: iso(h.created), type: 'parent', by, detail: `parent → ${it.toString}` });
      }
    }
  }

  // Status segments: created..first transition, transition..next, last..now.
  const segments = [];
  let segStart = createdMs;
  let segStatus = transitions[0]?.from ?? currentStatus;
  for (const t of transitions) {
    segments.push({ status: segStatus, from: segStart, to: t.ms });
    segStart = t.ms;
    segStatus = t.to;
  }
  segments.push({ status: segStatus, from: segStart, to: now, ongoing: true });

  const timeInStatus = {};
  for (const s of segments) timeInStatus[s.status] = (timeInStatus[s.status] || 0) + (s.to - s.from);
  const current = segments[segments.length - 1];

  // Browsing an issue does not imply seeing every comment: some are restricted to a role or
  // group. We read them as the app, so drop those rather than guess who may see them.
  const fetchedComments = comments.comments || [];
  const openComments = fetchedComments.filter((c) => !c.visibility);

  for (const c of openComments) {
    events.push({
      at: iso(c.created),
      type: 'comment',
      by: c.author?.displayName ?? 'unknown',
      detail: clip(adfText(c.body), 200),
    });
  }
  events.sort((a, b) => toMs(a.at) - toMs(b.at));

  const EVENT_CAP = 40;
  const shown = events.length > EVENT_CAP ? events.slice(-EVENT_CAP) : events;

  return contract({
    summary: {
      issue: key,
      title: clip(issue.fields?.summary || '', 120),
      current_status: currentStatus,
      current_assignee: issue.fields?.assignee?.displayName ?? 'Unassigned',
      created: iso(createdMs),
      age: human(now - createdMs),
      status_changes: transitions.length,
      in_current_status_for: human(current.to - current.from),
      time_in_status: Object.fromEntries(
        Object.entries(timeInStatus).map(([s, ms]) => [s, { days: days1(ms), human: human(ms) }])
      ),
      status_path: segments.map((s) => ({
        status: s.status,
        entered: iso(s.from),
        duration: human(s.to - s.from),
        ongoing: !!s.ongoing,
      })),
      comments_total: comments.total ?? fetchedComments.length,
      // Among the latest `maxComments` comments; older ones are not read at all.
      restricted_comments_hidden: fetchedComments.length - openComments.length,
      access_check: `issue checked for ${caller.displayName || 'caller'}`,
      hidden_items: 0, // a hidden issue is refused above, never partly returned
    },
    items: shown,
    total: events.length,
    hints: [
      `only the latest ${EVENT_CAP} events are listed; time_in_status covers the full history`,
      `raise \`maxComments\` (currently ${maxComments}) to see more comments`,
    ],
  });
});
