// Stub tests for the caller access check. Run with: npm test
// The real handlers run; only Forge's network function is replaced by a fake Jira.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeChangeVolume, getRecentActivity, findStalledWork, getIssueTimeline } from '../src/index.js';

const CALLER = '712020:11111111-2222-4333-8444-555555555555';
const CONTEXT = { principal: { accountId: CALLER } };
const OLD = '2020-01-01T00:00:00.000Z';

let calls; // every Jira path requested, in order
let logs; // everything written to the console
let jira; // what the fake Jira answers; tests change it
let checks; // how many access checks run at the same time

const json = (status, body) => new Response(JSON.stringify(body), { status });
const issue = (n) => ({
  id: String(n),
  key: `PLAT-${n}`,
  fields: { summary: `Title ${n}`, status: { name: 'Doing' }, assignee: { displayName: 'Secret Person' }, created: OLD, updated: new Date().toISOString() },
});

async function fakeJira(_options, path) {
  const url = new URL(String(path), 'https://jira.test');
  calls.push(url.pathname + url.search);
  if (url.pathname.endsWith('/user/viewissue/search')) {
    // A refused call can leave checks running into the next test, so each test has its own
    // counter object and late answers only touch the old one.
    const counter = checks;
    counter.now++;
    counter.max = Math.max(counter.max, counter.now);
    // Long enough for a whole batch to be in flight before the first answer arrives.
    await new Promise((resolve) => setTimeout(resolve, 20));
    counter.now--;
    assert.equal(url.searchParams.get('accountId'), CALLER);
    return jira.access(url.searchParams.get('projectKey'), url.searchParams.get('issueKey'));
  }
  if (url.pathname.endsWith('/approximate-count')) return json(200, { count: jira.issues.length });
  if (url.pathname.endsWith('/search/jql')) return json(200, { issues: jira.issues });
  if (url.pathname.endsWith('/changelog/bulkfetch')) return json(200, { issueChangeLogs: [] });
  if (url.pathname.endsWith('/statuses')) return json(200, [{ statuses: [{ name: 'Doing' }] }]);
  if (url.pathname.endsWith('/user/search')) return json(200, [{ accountId: CALLER, displayName: 'Secret Person' }]);
  if (url.pathname.endsWith('/comment')) return json(200, { comments: jira.comments, total: jira.comments.length });
  if (url.pathname.endsWith('/changelog')) return json(200, { values: [], isLast: true });
  return json(200, issue(1));
}

const granted = () => json(200, [{ accountId: CALLER, displayName: 'Secret Person' }]);
const denied = () => json(200, []);

beforeEach(() => {
  calls = [];
  logs = [];
  checks = { now: 0, max: 0 };
  jira = { issues: [issue(1), issue(2), issue(3)], comments: [], access: granted };
  global.__forge_fetch__ = fakeJira;
  for (const level of ['log', 'warn', 'error']) console[level] = (...args) => logs.push(args.join(' '));
});

const ALL = [
  ['summarize-change-volume', summarizeChangeVolume, { project: 'PLAT' }],
  ['get-recent-activity', getRecentActivity, { project: 'PLAT' }],
  ['find-stalled-work', findStalledWork, { project: 'PLAT' }],
  ['get-issue-timeline', getIssueTimeline, { issueKey: 'PLAT-1' }],
];
const PROJECT_TOOLS = ALL.slice(0, 3);

for (const [name, handler, input] of ALL) {
  test(`${name}: missing accountId is refused, even if the payload supplies one`, async () => {
    const payload = { ...input, accountId: CALLER, context: { principal: { accountId: CALLER } } };
    for (const context of [undefined, {}, { principal: {} }]) {
      const result = await handler(payload, context);
      assert.match(result.error, /Could not identify/);
      assert.ok(result.hint);
    }
    assert.deepEqual(calls, []);
  });

  test(`${name}: a failing access check refuses the call`, async () => {
    for (const status of [401, 403, 429, 500]) {
      calls = [];
      jira.access = () => json(status, { errorMessages: ['no'] });
      const result = await handler(input, CONTEXT);
      assert.match(result.error, new RegExp(`Could not verify your access.*${status}`));
      assert.equal(result.summary, undefined);
      assert.equal(calls.length, 1);
    }
    jira.access = () => { throw new Error('network'); };
    assert.match((await handler(input, CONTEXT)).error, /Could not verify/);
  });

  test(`${name}: allowed call keeps the contract and reports the check`, async () => {
    const result = await handler(input, CONTEXT);
    assert.deepEqual(Object.keys(result).sort(), ['generated_at', 'items', 'narrowing_hints', 'summary', 'total_matched', 'truncated']);
    assert.match(result.summary.access_check, /checked for Secret Person$/);
    assert.equal(result.summary.hidden_items, 0);
    assert.match(calls[0], /viewissue\/search/);
  });
}

for (const [name, handler, input] of PROJECT_TOOLS) {
  test(`${name}: project denied reads nothing else`, async () => {
    // 200 without the caller, 200 with someone else, unknown account, unknown project
    const answers = [denied, () => json(200, [{ accountId: 'other' }]), () => json(400, {}), () => json(404, {})];
    for (const answer of answers) {
      calls = [];
      jira.access = answer;
      const result = await handler({ ...input, assignee: 'Secret Person' }, CONTEXT);
      assert.equal(result.error, "You don't have access to project PLAT.");
      assert.equal(calls.length, 1);
    }
  });
}

for (const [name, handler, input] of PROJECT_TOOLS.slice(1)) {
  test(`${name}: hidden items are dropped and counted`, async () => {
    jira.access = (_project, key) => (key === 'PLAT-2' ? denied() : granted());
    const result = await handler(input, CONTEXT);
    assert.deepEqual(result.items.map((i) => i.key), ['PLAT-1', 'PLAT-3']);
    assert.equal(result.summary.hidden_items, 1);
    assert.equal(result.truncated, false);
    assert.ok(!JSON.stringify(result).includes('PLAT-2'));
  });

  test(`${name}: an unclear item check hides only that issue`, async (t) => {
    const unclear = {
      'server error': () => json(500, {}),
      'rate limit': () => json(429, {}),
      'unexpected shape': () => json(200, { users: [] }),
      'not JSON': () => new Response('<html>', { status: 200 }),
      'network failure': () => { throw new Error('network'); },
      timeout: () => new Promise(() => {}),
    };
    for (const [label, answer] of Object.entries(unclear)) {
      await t.test(label, async () => {
        jira.access = (_project, key) => (key === 'PLAT-2' ? answer() : granted());
        const result = await handler(input, CONTEXT);
        assert.deepEqual(result.items.map((i) => i.key), ['PLAT-1', 'PLAT-3']);
        assert.equal(result.summary.hidden_items, 1);
        assert.ok(!JSON.stringify(result).includes('PLAT-2'));
      });
    }
    assert.ok(!logs.join('\n').includes('PLAT-2'));
  });

  test(`${name}: checks run 5 at a time and only for named issues`, async () => {
    jira.issues = Array.from({ length: 30 }, (_, n) => issue(n + 1));
    await handler({ ...input, limit: 25 }, CONTEXT);
    // find-stalled-work also checks the least stuck issue, in the same run of batches.
    const expected = name === 'find-stalled-work' ? 26 : 25;
    assert.equal(calls.filter((c) => c.includes('issueKey=')).length, expected);
    assert.equal(checks.max, 5);
  });
}

test('find-stalled-work: least_stuck outside items is named when the caller may see it', async () => {
  const result = await findStalledWork({ project: 'PLAT', limit: 1 }, CONTEXT);
  assert.deepEqual(result.items.map((i) => i.key), ['PLAT-1']);
  assert.equal(result.summary.least_stuck.key, 'PLAT-3');
  assert.equal(calls.filter((c) => c.includes('issueKey=PLAT-3')).length, 1);
});

test('find-stalled-work: least_stuck.key is null when denied or unclear', async () => {
  for (const answer of [denied, () => json(500, {})]) {
    jira.access = (_project, key) => (key === 'PLAT-3' ? answer() : granted());
    const outside = await findStalledWork({ project: 'PLAT', limit: 1 }, CONTEXT);
    assert.equal(outside.summary.least_stuck.key, null);
    assert.equal(outside.summary.hidden_items, 0); // it was never one of the items
    const inside = await findStalledWork({ project: 'PLAT' }, CONTEXT);
    assert.equal(inside.summary.least_stuck.key, null);
    assert.equal(inside.summary.hidden_items, 1);
  }
});

test('get-issue-timeline: comments restricted to a role or group are dropped and counted', async () => {
  const comment = (text, visibility) => ({
    created: OLD,
    author: { displayName: 'Author' },
    body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    ...(visibility && { visibility }),
  });
  jira.comments = [
    comment('open text'),
    comment('role text', { type: 'role', value: 'Administrators' }),
    comment('group text', { type: 'group', value: 'staff' }),
  ];
  const result = await getIssueTimeline({ issueKey: 'PLAT-1' }, CONTEXT);
  assert.deepEqual(result.items.filter((i) => i.type === 'comment').map((i) => i.detail), ['open text']);
  assert.equal(result.summary.restricted_comments_hidden, 2);
  assert.ok(!/role text|group text|Administrators|staff/.test(JSON.stringify(result)));
});

test('get-issue-timeline: denied and non-existent issues look identical', async () => {
  jira.access = denied;
  const noAccess = await getIssueTimeline({ issueKey: 'PLAT-1' }, CONTEXT);
  assert.equal(calls.length, 1);
  jira.access = () => json(404, {});
  const missing = await getIssueTimeline({ issueKey: 'PLAT-1' }, CONTEXT);
  assert.deepEqual(noAccess, missing);
  assert.match(noAccess.error, /not found, or you have no access/);
});

test('logs hold no account IDs, names or Jira data', async () => {
  for (const [, handler, input] of ALL) {
    for (const access of [granted, denied, () => json(500, { errorMessages: ['Secret Person'] })]) {
      jira.access = access;
      await handler({ ...input, assignee: 'Secret Person', context: { cloudId: 'cloud-secret' } }, CONTEXT);
    }
  }
  await getRecentActivity({ project: 'Secret Person!' }, CONTEXT);
  jira.access = granted;
  global.__forge_fetch__ = async (options, path) =>
    String(path).includes('viewissue') ? fakeJira(options, path) : json(500, { errorMessages: [`Secret Person ${CALLER}`] });
  for (const [, handler, input] of ALL) await handler(input, CONTEXT);
  const all = logs.join('\n');
  assert.ok(all.includes('get-recent-activity {"project":"PLAT","hours":24,"limit":10,"assignee":"(set)"}'));
  assert.ok(all.includes('jira_500'));
  for (const secret of [CALLER, 'Secret Person', 'cloud-secret', 'Title 1']) assert.ok(!all.includes(secret), `leaked: ${secret}`);
});
