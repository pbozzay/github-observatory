import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createObservatory } from '../src/data.mjs';
import { homePreview } from '../src/home-preview.mjs';
import { createServer } from '../src/server.mjs';
import { request } from 'node:http';

const at = '2026-06-20T12:00:00.000Z';
const older = '2026-06-18T12:00:00.000Z';
const preview = service => homePreview({ service, now: () => Date.parse(at), notifications: {
  list: () => ({ status: 'ready', items: [], unreadCount: 0, hasMore: false }),
} });
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'home-activity-'));
  const dbPath = join(root, 'observatory.sqlite');
  let providerCalls = 0;
  const service = await createObservatory({ dbPath, now: () => new Date(at), fetchImpl: () => {
    providerCalls++; throw new Error('Provider calls forbidden');
  } });
  const db = new DatabaseSync(dbPath);
  t.after(async () => { db.close(); await service.close(); await rm(root, { recursive: true, force: true }); });
  for (const [id, owner, name, visibility, archived, paused] of [
    ['1', 'viewer', 'own', 'public', 0, 0], ['2', 'other', 'followed', 'private', 1, 0], ['3', 'viewer', 'paused', 'public', 0, 1],
  ]) {
    db.prepare('INSERT INTO repositories(id,owner,name,visibility,archived,branch,access,paused) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, owner, name, visibility, archived, 'main', visibility === 'private' ? 'token' : 'public', paused);
    for (const metric of ['commits', 'merged_prs', 'activity']) db.prepare('INSERT INTO runs VALUES(?,?,?,?,?,?)')
      .run(id, metric, 'ok', at, metric === 'activity' ? older : at, 'Synthetic collected source');
  }
  const insert = ({ repo = '1', key, type = 'issue_comment', date = '2026-06-19T12:00:00.000Z', suffix = '/issues/7#issuecomment-8', metadata = { number: 7, commentId: 8 }, title = 'Subject', author = 'viewer', authoritative = false }) => {
    const repository = repo === '1' ? 'viewer/own' : repo === '2' ? 'other/followed' : 'viewer/paused';
    const id = `${repo}:${authoritative ? type : 'github_events'}:${key}`;
    const context = JSON.stringify({ metadata, actor: { login: author }, summary: 'SUMMARY_CANARY', body: 'BODY_CANARY' });
    const values = [id, repo, type, date.slice(0, 10), title, `https://github.com/${repository}${suffix}`, author];
    if (authoritative) {
      db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?)').run(...values);
      if (date.includes('T')) db.prepare('INSERT INTO event_context VALUES(?,?,?,?,?)').run(id, date, at, type, context);
    } else db.prepare('INSERT INTO activity_feed VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(...values, date, at, 'github_events', context);
    return id;
  };
  return { db, dbPath, service, insert, providerCalls: () => providerCalls };
}

test('Home mixed activity filters before COUNT/LIMIT across all active watches and preserves five commits', async t => {
  const { db, service, insert, providerCalls } = await fixture(t);
  for (let i = 1; i <= 25; i++) insert({ key: String(i), type: 'stars', suffix: '', metadata: {}, date: '2026-06-20T10:00:00.000Z' });
  const ids = [];
  for (let i = 1; i <= 22; i++) ids.push(insert({ key: String(100 + i), repo: i % 2 ? '1' : '2', date: `2026-06-19T10:00:${String(i).padStart(2, '0')}.000Z` }));
  insert({ key: '999', repo: '3', date: at });
  insert({ key: '998', date: '2026-06-20T13:00:00.000Z' });
  for (let i = 1; i <= 6; i++) insert({ key: `a${i}`, type: 'commits', authoritative: true, suffix: `/commit/a${i}`, metadata: { sha: `a${i}` }, date: '2025-01-01' });
  const result = preview(service);
  assert.ok(result.activity, 'additive activity projection must exist');
  assert.equal(result.activity.status, 'ready');
  assert.equal(result.activity.total, 28);
  assert.equal(result.activity.items.length, 20);
  assert.equal(result.activity.hasMore, true);
  assert.deepEqual(result.activity.items.map(item => item.id), ids.slice().reverse().slice(0, 20));
  assert.equal(result.activity.items[0].repository, 'other/followed');
  assert.equal(result.activity.items[1].author, 'viewer', 'no self-exclusion');
  assert.equal(result.commits.items.length, 5); assert.equal(result.commits.hasMore, true);
  assert.equal(result.commits.items[0].occurredAt, '2025-01-01');
  const rest = service.activity({ type: 'recent', offset: 20, limit: 20 });
  assert.equal(rest.total, 28); assert.equal(rest.events.length, 8); assert.equal(rest.hasMore, false);
  assert.equal(service.activity({ type: 'recent', repository: '2' }).total, 11);
  assert.equal(service.activity({ type: 'recent', visibility: 'private', archived: true, search: 'FOLLOWED' }).total, 11);
  assert.equal(service.activity({ type: 'recent', range: '7' }).total, 22);
  assert.equal(service.activity({ type: 'recent', offset: 99 }).hasMore, false);
  assert.equal(providerCalls(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM activity_feed').get().n, 49, 'read did not delete filtered records');
});

test('mixed readiness and oldest freshness cover each source on every watch, never unrelated snapshots', async t => {
  const { db, service, insert } = await fixture(t);
  insert({ key: '1' });
  db.exec("UPDATE runs SET status='forbidden',last_success=NULL WHERE repo_id='3'");
  let result = preview(service).activity;
  assert.equal(result.status, 'ready'); assert.equal(result.updatedAt, older);
  assert.deepEqual(result.sources, { commits: { status: 'ready', updatedAt: at }, merged_prs: { status: 'ready', updatedAt: at }, activity: { status: 'ready', updatedAt: older } });
  for (const source of ['activity', 'commits', 'merged_prs']) {
    db.prepare("UPDATE runs SET status='forbidden' WHERE repo_id='2' AND metric=?").run(source);
    result = preview(service).activity;
    assert.equal(result.status, 'partial'); assert.equal(result.updatedAt, older);
    assert.equal(result.sources[source].status, 'partial'); assert.equal(result.items.length, 1);
    assert.match(result.coverage.label, /unavailable|incomplete/);
    assert.equal(service.activity({ type: 'recent', repository: '1' }).status, 'ready');
    db.prepare("UPDATE runs SET status='ok' WHERE repo_id='2' AND metric=?").run(source);
  }
  db.exec("UPDATE runs SET last_success=NULL WHERE repo_id='2' AND metric='activity'");
  result = preview(service).activity;
  assert.equal(result.status, 'partial'); assert.equal(result.updatedAt, null);
  assert.equal(result.sources.commits.updatedAt, at);
  db.exec("UPDATE runs SET status='empty_repository',last_success=NULL WHERE metric='commits'");
  assert.equal(preview(service).activity.sources.commits.status, 'ready');
  assert.equal(preview(service).activity.sources.commits.updatedAt, at);
  db.exec("UPDATE runs SET status='empty_repository',last_success=NULL WHERE metric='activity'");
  assert.equal(preview(service).activity.sources.activity.status, 'partial');
  db.exec('DELETE FROM runs');
  result = preview(service).activity;
  assert.equal(result.status, 'partial'); assert.equal(result.updatedAt, null); assert.equal(result.total, 1);
  db.exec('UPDATE repositories SET paused=1');
  result = preview(service).activity;
  assert.equal(result.status, 'ready'); assert.equal(result.updatedAt, null);
  assert.deepEqual(result.items, []); assert.equal(result.total, 0); assert.equal(result.hasMore, false);
  assert.equal(result.coverage.complete, false);
});

test('every retained interaction type and exact specific link survives; ties and day precision stay deterministic', async t => {
  const { db, service, insert } = await fixture(t);
  const cases = [
    ['issues', '/issues/7', { number: 7 }], ['issue_comment', '/issues/7#issuecomment-8', { number: 7, commentId: 8 }],
    ['issue_comment', '/pull/7#issuecomment-8', { number: 7, commentId: 8 }],
    ['pull_requests', '/pull/7', { number: 7 }], ['pull_request_review', '/pull/7', { number: 7 }],
    ['pull_request_review_comment', '/pull/7#discussion_r8', { number: 7, commentId: 8 }],
    ['discussion', '/discussions/7', { number: 7 }], ['discussion_comment', '/discussions/7#discussioncomment-8', { number: 7, commentId: 8 }],
    ['commit_comment', '/commit/aa', { sha: 'aa' }], ['pushes', '', {}],
    ['issue_comment', '', {}], ['commit_comment', '', {}],
  ];
  const ids = cases.map(([type, suffix, metadata], i) => insert({ key: String(100 + i), type, suffix, metadata }));
  const merged = insert({ key: '7', type: 'merged_prs', suffix: '/pull/7', metadata: { number: 7 }, authoritative: true });
  // Existing view reconciles a matching Events merge with the authoritative row.
  insert({ key: '777', type: 'merged_prs', suffix: '/pull/7', metadata: { number: 7 } });
  // Use the existing collector's canonical merge identity, not the raw event ID.
  db.prepare('UPDATE activity_feed SET id=? WHERE id=?').run(merged, '1:github_events:777');
  const result = preview(service).activity;
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.items.map(item => item.id), [...ids, merged]);
  assert.equal(result.total, 13);
  cases.forEach(([, suffix], i) => assert.equal(result.items[i].url, 'https://github.com/viewer/own' + suffix));
  for (const item of result.items) assert.deepEqual(Object.keys(item).sort(), ['author', 'id', 'occurredAt', 'repository', 'title', 'type', 'url']);
  assert.ok(!JSON.stringify(result).includes('CANARY'));
});

test('activity rejects malformed IDs, repository/link relationships, timestamps and inconsistent page contracts', async t => {
  const { service, insert } = await fixture(t);
  insert({ key: '1' });
  const feed = service.activity({ type: 'recent', limit: 20 });
  const project = change => preview({ ...service, activity: query => query.type === 'recent'
    ? { ...feed, ...change } : service.activity(query) });
  for (const change of [
    { id: '1:github_events:1\n' }, { id: '1:github_events:' + '1'.repeat(41) }, { id: '2:github_events:1' },
    { id: '1:commits:aa' }, { repositoryId: '2' }, { repository: 'viewer/..' }, { repository: 'viewer-/own' },
    { repository: 'viewer/own\n' }, { type: 'stars' }, { date: '2026-02-30' }, { date: '2026-06-20T24:00:00Z' },
    { type: 'commit_comment', metadata: { sha: 'aa\n' }, url: 'https://github.com/viewer/own/commit/aa\n' },
    { date: 'June 20, 2026' }, { date: null },
    ...['javascript:alert(1)', 'https://github.com.evil.test/viewer/own/issues/7', 'https://github.com/viewer/other/issues/7',
      'https://github.com/viewer/own/issues/7#issuecomment-9', 'https://github.com/viewer/own/issues/8',
      'https://github.com/viewer/own/issues/7?secret=CANARY', 'https://github.com/viewer/own/issues/7\n',
      'https://github.com/viewer/own/issues/%37', 'https://github.com/viewer/own/issues/7#discussion_r8',
      'https://github.com/viewer/own/issues/7/../8'].map(url => ({ url })),
  ]) {
    const result = project({ events: [{ ...feed.events[0], ...change }] });
    assert.equal(result.activity.status, 'error', JSON.stringify(change));
    assert.equal(result.activity.total, null); assert.equal(result.activity.hasMore, null);
    assert.deepEqual(result.activity.items, []); assert.equal(result.status, 'error');
    assert.equal(result.commits.status, 'ready'); assert.equal(result.notifications.status, 'ready');
  }
  for (const change of [{ total: -1 }, { total: 0 }, { total: 1.5 }, { total: Number.MAX_SAFE_INTEGER + 1 },
    { hasMore: true }, { events: [] }, { status: 'ok' }, { sources: {} },
    { sources: { ...feed.sources, activity: { status: 'partial', updatedAt: older } } },
    { updatedAt: at }, { sources: { ...feed.sources, commits: { status: 'ready', updatedAt: 'tomorrow' } } },
    { events: [feed.events[0], feed.events[0]], total: 2 }]) assert.equal(project(change).activity.status, 'error', JSON.stringify(change));
});

test('safe descriptive text is bounded, legacy commit dates preserved and components fail independently', async t => {
  const { service, insert } = await fixture(t);
  insert({ key: '1', title: 'Title '.repeat(60) + '\nBODY_CANARY', author: 'Author '.repeat(40) });
  insert({ key: '2', title: '```js\nCODE_CANARY', author: 'Person <hidden@example.invalid>' });
  insert({ key: 'aa', type: 'commits', suffix: '/commit/aa', metadata: { sha: 'aa' }, authoritative: true, date: '2025-01-01', title: 'Commit aa' });
  const result = preview(service);
  assert.equal(result.activity.items[0].title.length, 200); assert.equal(result.activity.items[0].author.length, 100);
  assert.equal(result.activity.items[1].title, 'Repository activity');
  assert.equal(result.activity.items[2].title, 'Commit (title unavailable)');
  assert.equal(result.activity.items[2].occurredAt, '2025-01-01');
  for (const canary of ['CANARY', 'hidden@example.invalid', '<']) assert.ok(!JSON.stringify(result.activity).includes(canary));
  const failed = preview({ ...service, activity: query => { if (query.type === 'recent') throw new Error('PRIVATE_CANARY'); return service.activity(query); } });
  assert.equal(failed.activity.status, 'error'); assert.deepEqual(failed.commits, result.commits);
  assert.deepEqual(failed.summary, result.summary); assert.deepEqual(failed.notifications, result.notifications);
  assert.ok(!JSON.stringify(failed).includes('PRIVATE_CANARY'));
  const failedSummary = preview({ ...service, dashboard: () => { throw new Error('PRIVATE_CANARY'); } });
  assert.deepEqual(failedSummary.activity, result.activity);
});

test('real HTTP preview performs two bounded activity reads with no acquisition or database writes', async t => {
  const { dbPath, service, insert, providerCalls } = await fixture(t);
  insert({ key: '1' });
  const observer = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => observer.close());
  const version = observer.prepare('PRAGMA data_version').get().data_version;
  const before = service.dashboard(), queries = [];
  const forbidden = () => assert.fail('Home read must not acquire or mutate');
  const inbox = { status: 'ready', items: [], unreadCount: 0, hasMore: false, updatedAt: older };
  const server = createServer({ service: { ...service, sync: forbidden, discover: forbidden, notificationContext: forbidden,
    activity: query => { queries.push(query); return service.activity(query); } },
    notifications: { list: () => structuredClone(inbox), refresh: forbidden, markRead: forbidden },
    publicDir: '.', unlockKey: 'synthetic-local-key', publicOrigin: 'https://observatory.example.test',
    proxyKey: 'synthetic_proxy_secret_12345678901234567890', homeToken: 'synthetic_home_secret_123456789012345678901' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (let i = 0; i < 3; i++) {
    const response = await new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: server.address().port, path: '/api/home-preview',
        headers: { Host: 'observatory.example.test', Authorization: 'Bearer synthetic_home_secret_123456789012345678901' } }, res => {
        let body = ''; res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(body) }));
      });
      req.on('error', reject); req.end();
    });
    assert.equal(response.status, 200); assert.match(response.headers['cache-control'], /no-store/);
    assert.equal(response.headers['set-cookie'], undefined); assert.equal(response.body.activity.total, 1);
    assert.equal(response.body.activity.items[0].type, 'issue_comment');
    assert.equal(response.body.notifications.updatedAt, older);
  }
  assert.deepEqual(queries, Array.from({ length: 3 }, () => [
    { type: 'commits', range: 'all', offset: 0, limit: 5 }, { type: 'recent', range: 'all', offset: 0, limit: 20 },
  ]).flat());
  assert.equal(providerCalls(), 0); assert.equal(observer.prepare('PRAGMA data_version').get().data_version, version);
  assert.deepEqual(service.dashboard(), before);
});

test('actual collector normalization feeds Home comments, reviews, issues, PRs, discussions, pushes and commits', async t => {
  const eventDate = '2026-06-19T10:00:00.000Z';
  const web = 'https://github.com/viewer/sample';
  const payloads = [
    ['IssuesEvent', { action: 'opened', issue: { number: 7, title: 'Issue subject' } }],
    ['IssueCommentEvent', { action: 'created', issue: { number: 7, title: 'Issue subject' }, comment: { id: 8, html_url: `${web}/issues/7#issuecomment-8`, body: 'BODY_CANARY' } }],
    ['PullRequestEvent', { action: 'opened', pull_request: { number: 9, title: 'Pull subject' } }],
    ['PullRequestReviewEvent', { action: 'created', pull_request: { number: 9, title: 'Pull subject' }, review: { id: 10, body: 'BODY_CANARY' } }],
    ['PullRequestReviewCommentEvent', { action: 'created', pull_request: { number: 9, title: 'Pull subject' }, comment: { id: 11, html_url: `${web}/pull/9#discussion_r11`, body: 'BODY_CANARY' } }],
    ['DiscussionEvent', { action: 'created', discussion: { number: 12, title: 'Discussion subject' } }],
    ['DiscussionCommentEvent', { action: 'created', discussion: { number: 12, title: 'Discussion subject' }, comment: { id: 13, html_url: `${web}/discussions/12#discussioncomment-13`, body: 'BODY_CANARY' } }],
    ['CommitCommentEvent', { comment: { commit_id: 'aa', body: 'BODY_CANARY' } }],
    ['PushEvent', { ref: 'refs/heads/main' }],
    ['PullRequestEvent', { action: 'closed', pull_request: { number: 14, title: 'Merged subject', merged: true, merged_at: eventDate } }],
  ];
  const commits = [{ sha: 'aa', commit: { message: 'Actual commit', committer: { date: eventDate } }, author: { login: 'viewer' } }];
  const actorFor = index => index === 1 ? { login: 'reviewer[bot]', email: 'hidden@example.invalid' }
    : index === 2 ? { name: 'Person '.repeat(30), email: 'hidden@example.invalid' } : index === 3 ? {} : { login: 'viewer' };
  let calls = 0, reading = false;
  const service = await createObservatory({ dbPath: ':memory:', now: () => new Date(at), fetchImpl: async input => {
    assert.equal(reading, false, 'projection must not acquire'); calls++;
    const path = new URL(input).pathname;
    if (path.endsWith('/events')) return Response.json(payloads.map(([type, payload], i) => ({ id: String(i + 1), type, created_at: eventDate, actor: actorFor(i), repo: { id: 1 }, payload })));
    if (path.endsWith('/commits')) return Response.json(commits);
    if (path.endsWith('/pulls')) return Response.json([{ number: 14, title: 'Merged subject', merged_at: eventDate, updated_at: eventDate }]);
    if (path.endsWith('/traffic/views')) return Response.json({ views: [] });
    if (path.endsWith('/traffic/clones')) return Response.json({ clones: [] });
    if (path === '/repos/viewer/sample') return Response.json({ id: 1, owner: { login: 'viewer' }, name: 'sample', private: false, archived: false, default_branch: 'main', stargazers_count: 0, forks_count: 0 });
    return Response.json([]);
  } });
  t.after(() => service.close());
  await service.addWatch({ repository: 'viewer/sample', access: 'public' }); await service.sync();
  const before = calls; reading = true;
  const result = preview(service);
  assert.equal(result.activity.status, 'ready'); assert.equal(result.activity.total, 11);
  assert.equal(result.activity.hasMore, false); assert.equal(result.activity.coverage.complete, false);
  assert.deepEqual(new Set(result.activity.items.map(item => item.type)), new Set([
    'commits', 'merged_prs', 'issues', 'issue_comment', 'pull_requests', 'pull_request_review',
    'pull_request_review_comment', 'discussion', 'discussion_comment', 'commit_comment', 'pushes',
  ]));
  assert.equal(result.commits.items.length, 1); assert.equal(service.dashboard('7').repos[0].metrics.commits.value, 1);
  assert.equal(result.activity.items.find(item => item.type === 'issue_comment').url, `${web}/issues/7#issuecomment-8`);
  assert.equal(result.activity.items.find(item => item.type === 'pull_request_review_comment').url, `${web}/pull/9#discussion_r11`);
  assert.equal(result.activity.items.find(item => item.type === 'discussion_comment').url, `${web}/discussions/12#discussioncomment-13`);
  for (const [id, author] of [
    ['1:github_events:1', 'viewer'], ['1:github_events:2', 'reviewer[bot]'],
    ['1:github_events:3', 'Person '.repeat(30).trim().slice(0, 100)], ['1:github_events:4', null],
    ['1:commits:aa', 'viewer'],
  ]) {
    assert.equal(result.activity.items.find(item => item.id === id).author, author, `retained actor/author for ${id}`);
    assert.equal(service.activity({ type: 'recent' }).events.find(item => item.id === id).author ?? null, author);
  }
  assert.ok(!JSON.stringify(result).includes('hidden@example.invalid'));
  assert.equal(calls, before); assert.ok(!JSON.stringify(result).includes('BODY_CANARY'));
});
