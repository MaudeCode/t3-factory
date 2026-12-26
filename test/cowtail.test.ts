import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { StatementSync } from 'node:sqlite';
import { join } from 'node:path';
import { Store, type Job, type Plan } from '../src/store.ts';
import { providerFailureFixture } from './dispatch-fixture.ts';
import { CowtailNotifier, cowtailSettings, type CowtailSettings } from '../src/cowtail.ts';
import { configSchema, loadConfig } from '../src/config.ts';
import { saveSettings } from '../src/settings.ts';
import { createTempDir, createTestConfig, onCleanup, setEnv } from './test-env.ts';

const PR = 'https://github.com/org/repo/pull/7', TOKEN = 'cts_fixture-token', URL_ = 'https://cowtail.example.com';
const DEFAULTS = { needsYou: 'today', failed: 'today', providerAuth: 'now', quotaHold: 'today', noPr: 'today', finished: 'whenever', intake: 'whenever', intakeProblems: 'today', intakePromoted: 'whenever', intakeHeld: 'today', intakeNeedsYou: 'today' } as const;
const UNCONFIRMED = 'Dismissed because T3 could not confirm the launch';
const job = (over: Partial<Job> = {}): Job => ({
  id: '11111111-1111-4111-8111-111111111111', kind: 'ticket', projectId: 'p', taskId: 't', ticketKey: 'APP-1', threadId: 'th', messageId: 'm',
  createdAt: '2026-01-01T00:00:00.000Z', state: 'running', reason: 'Claude is executing', lastPersonalActivity: null, reportPath: '/tmp/none.json', command: null,
  prUrls: [], completedAt: null, modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5', options: [] }, providerDriver: 'claudeAgent', ...over,
});
const plan = (over: Partial<Plan> = {}): Plan => ({
  id: 'plan-1', createdAt: '2026-01-01T00:00:00.000Z', epic: { id: 'epic-1', title: 'Phone alerts' }, tickets: [], model: 'opus', overrideLimits: false, state: 'active', ...over,
});

function fixture(t: TestContext, request: (url: URL, init: RequestInit) => Promise<Response> = async () => new Response('{}'), settings: () => CowtailSettings | undefined = () => ({ url: URL_, token: TOKEN, events: DEFAULTS })) {
  const store = new Store(createTempDir(t)), sent: { url: string; init: RequestInit; body: any }[] = [];
  const notifier = new CowtailNotifier(store, settings, (async (url: URL, init: RequestInit) => {
    sent.push({ url: String(url), init, body: JSON.parse(String(init.body)) });
    return request(url, init);
  }) as typeof fetch);
  store.onEvent = notifier.notify;
  onCleanup(t, () => store.close());
  return { store, sent, notifier };
}
const OTHER = '22222222-2222-4222-8222-222222222222';
const quotaCheck = (store: Store, at: string, reason = 'quota-budget') =>
  store.decisionRecorder({ workKind: 'tickets', providerDriver: 'codex' })({ reason: 'watching-streams', at, eligible: 1, streams: [{ driver: 'codex', provider: 'Codex', reason }] });

test('Cowtail reads only PR links and only for events that can notify', t => {
  const events: CowtailSettings['events'] = { ...DEFAULTS, needsYou: 'off', finished: 'off', noPr: 'off' };
  const { store, notifier, sent } = fixture(t, undefined, () => ({ url: URL_, token: TOKEN, events }));
  const run = job({ prUrls: [PR], command: { prompt: 'private prompt' } });
  store.save(run);
  const read = t.mock.method(StatementSync.prototype, 'get');
  const notify = (kind: string, state = '') => notifier.notify({ id: 1, time: run.createdAt, kind, jobId: run.id, text: 'APP-1', data: { state } });
  for (const kind of ['job.created', 'job.phase', 'job.pr', 'job.timing', 'cleanup.started']) notify(kind);
  notify('job.state', 'waiting');
  notify('job.state', 'complete');
  assert.equal(read.mock.callCount(), 0, 'irrelevant and disabled events skip SQLite');
  events.finished = 'today';
  notify('job.state', 'complete');
  assert.deepEqual(read.mock.calls.map(call => Object.values(call.result!)), [[JSON.stringify([PR])]]);
  assert.equal(sent[0].body.links[0].url, PR);
});

test('a run that needs the owner and then merges its PR posts one question and one done item', t => {
  const f = fixture(t);
  f.store.save(job());
  f.store.save(job({ state: 'waiting', reason: 'Merge PR #7?', prUrls: [PR] }));
  f.store.save(job({ state: 'running', reason: 'Owner answered', prUrls: [PR] }));
  f.store.save(job({ state: 'complete', reason: '', prUrls: [PR], completedAt: '2026-01-01T01:00:00.000Z' }));
  assert.deepEqual(f.sent.map(s => s.body), [
    { kind: 'question', urgency: 'today', title: 'APP-1 needs you', body: 'Merge PR #7?', links: [{ label: 'org/repo/pull/7', url: PR }],
      dedupeKey: `t3-factory:job.state:${job().id}:waiting`, context: { ticketKey: 'APP-1', projectId: 'p' } },
    { kind: 'done', urgency: 'whenever', title: 'APP-1 finished', links: [{ label: 'org/repo/pull/7', url: PR }],
      dedupeKey: `t3-factory:job.state:${job().id}:complete`, context: { ticketKey: 'APP-1', projectId: 'p' } },
  ]);
  for (const { url, init } of f.sent) {
    assert.equal(url, 'https://cowtail.example.com/actions/api/items');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal((init.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`);
  }
});

test('a run that ends without a PR or an unconfirmed launch posts for today; an owner dismissal or a cancelled or dispatched plan posts nothing', t => {
  const f = fixture(t);
  const owner = '33333333-3333-4333-8333-333333333333';
  f.store.save(job());
  f.store.save(job({ state: 'complete', reason: 'No work' }));
  f.store.save(job({ id: OTHER, taskId: 't2' }));
  f.store.save(job({ id: OTHER, taskId: 't2', state: 'dismissed', reason: UNCONFIRMED }));
  f.store.save(job({ id: owner, taskId: 't3' }));
  f.store.save(job({ id: owner, taskId: 't3', state: 'dismissed', reason: 'Dismissed by the owner', prUrls: [PR] }));
  f.store.savePlan(plan());
  f.store.savePlan(plan({ state: 'cancelled' }));
  const target = { id: 't3', key: 'APP-3', title: 'Run', projectId: 'p', status: 'todo', priority: 'high', createdAt: '2026-01-01T00:00:00.000Z', runnable: true, blockedBy: [], done: false };
  f.store.savePlan(plan({ id: 'plan-2', epic: undefined, queued: true, target }));
  f.store.savePlan(plan({ id: 'plan-2', epic: undefined, queued: true, target, state: 'done' }));
  assert.deepEqual(f.sent.map(s => s.body), [
    { kind: 'done', urgency: 'today', title: 'APP-1 finished without a PR', body: 'No work', dedupeKey: `t3-factory:job.state:${job().id}:complete`, context: { ticketKey: 'APP-1', projectId: 'p' } },
    { kind: 'failure', urgency: 'today', title: 'APP-1 was dismissed', body: UNCONFIRMED, dedupeKey: `t3-factory:job.state:${OTHER}:dismissed`, context: { ticketKey: 'APP-1', projectId: 'p' } },
  ]);
});

test('a finished Epic posts one done item for the inbox', t => {
  const f = fixture(t);
  f.store.savePlan(plan());
  f.store.savePlan(plan({ state: 'done', finishedAt: '2026-01-02T00:00:00.000Z' }));
  assert.deepEqual(f.sent.map(s => s.body), [{ kind: 'done', urgency: 'whenever', title: 'Epic Phone alerts finished', dedupeKey: 't3-factory:plan.state:plan-1:done' }]);
});

test('a failed dispatch and a new quota hold each post one item for today', t => {
  const f = fixture(t);
  f.store.record('dispatch.failed', 'Dispatch of APP-1 failed', { requestId: 'req-1', stage: 't3.shell', message: 'T3 unreachable', ticketKey: 'APP-1', projectId: 'p', state: 'failed' });
  quotaCheck(f.store, '2026-01-01T02:00:00.000Z'); quotaCheck(f.store, '2026-01-01T02:05:00.000Z');
  assert.deepEqual(f.sent.map(s => s.body), [
    { kind: 'failure', urgency: 'today', title: 'Dispatch of APP-1 failed', body: 't3.shell: T3 unreachable', dedupeKey: 't3-factory:dispatch.failed:req-1:failed', context: { ticketKey: 'APP-1', projectId: 'p' } },
    { kind: 'fyi', urgency: 'today', title: 'Codex work held for quota', body: 'waiting for budget', dedupeKey: 't3-factory:quota.hold:codex:2026-01-01T02:00:00.000Z:held' },
  ]);
});

test('intake posts each report it triages, promotes, cannot promote, queues or holds for the owner, asks the owner about spam it must confirm, and posts nothing for cancelled spam or a closed report', t => {
  setEnv(t, 'FORGE_PUBLIC_ORIGIN', 'https://factory.example.com');
  const f = fixture(t);
  const triage = (outcome: string, text: string, extra: Record<string, unknown> = {}) =>
    f.store.record('triage', `INB-1 ${text}`, { ticket: 'INB-1', outcome, ticketId: 'report-1', inboxId: 'inbox', projectId: 'p', project: 'App', ...extra });
  triage('triaged', 'triaged: actionable', { verdict: 'actionable' });
  triage('triaged', 'triaged: spam', { verdict: 'spam', ownerConfirms: true });
  // An inbox without confirmed feedback cancels spam itself: nothing to ask.
  f.store.record('triage', 'INB-2 triaged: spam', { ticket: 'INB-2', outcome: 'triaged', verdict: 'spam', ticketId: 'report-2', inboxId: 'inbox', projectId: 'p', project: 'App' });
  triage('needs-owner', 'needs the owner: sensitive: workType sec', { reason: 'sensitive: workType sec' });
  triage('unconfirmed', 'not confirmed as a duplicate of EX-1: no answer', { reason: 'no answer' });
  triage('promotion-blocked', 'promotion blocked: injection suspected', { reason: 'injection suspected' });
  triage('promotion-queued', 'promotion queued: 3 promotions in the last 24 hours', { reason: '3 promotions in the last 24 hours' });
  triage('closed', 'closed during triage', { reason: 'closed during triage' });
  triage('promoted', 'promoted to APP-9', { promoted: 'APP-9', promotedId: 'ticket-9' });
  const item = (kind: string, urgency: string, title: string, outcome: string, body?: string, links?: { label: string; url: string }[]) =>
    ({ kind, urgency, title: `INB-1 ${title}`, ...body ? { body } : {}, ...links ? { links } : {}, dedupeKey: `t3-factory:triage:report-1:${outcome}`, context: { ticketKey: 'INB-1', projectId: 'p' } });
  assert.deepEqual(f.sent.map(s => s.body), [
    item('fyi', 'whenever', 'triaged: actionable', 'triaged'),
    { ...item('question', 'today', 'looks like spam', 'triaged', 'Confirm spam closes the report and tells anyone following it; Not spam triages it again.', [{ label: 'Open report', url: 'https://factory.example.com/sources?ticket=INB-1' }]), dedupeKey: 't3-factory:triage:report-1:triaged:spam' },
    item('question', 'today', 'needs the owner: sensitive: workType sec', 'needs-owner', 'sensitive: workType sec', [{ label: 'Open report', url: 'https://factory.example.com/sources?ticket=INB-1' }]),
    item('question', 'today', 'not confirmed as a duplicate of EX-1: no answer', 'unconfirmed:ad03eb5e16bba9a9', 'no answer', [{ label: 'Open report', url: 'https://factory.example.com/sources?ticket=INB-1' }]),
    item('failure', 'today', 'promotion blocked: injection suspected', 'promotion-blocked', 'injection suspected'),
    item('fyi', 'today', 'promotion queued: 3 promotions in the last 24 hours', 'promotion-queued', '3 promotions in the last 24 hours'),
    item('done', 'whenever', 'promoted to APP-9', 'promoted'),
  ]);
});

test('a triage quota pause posts one fyi item for today', t => {
  const f = fixture(t);
  f.store.record('triage.hold', 'Inbox triage paused for quota: quota-budget', { holdId: '2026-01-01T03:00:00.000Z', reason: 'quota-budget', state: 'held' });
  assert.deepEqual(f.sent.map(s => s.body), [
    { kind: 'fyi', urgency: 'today', title: 'Inbox triage paused for quota: quota-budget', body: 'quota-budget', dedupeKey: 't3-factory:triage.hold:2026-01-01T03:00:00.000Z:held' },
  ]);
});

for (const urgency of ['off', 'whenever', 'today', 'now'] as const) test(`every event set to ${urgency} ${urgency === 'off' ? 'posts nothing while the test button still posts' : 'posts its fixed kind at that urgency'}`, async t => {
  const events = { needsYou: urgency, failed: urgency, providerAuth: urgency, quotaHold: urgency, noPr: urgency, finished: urgency, intake: urgency, intakeProblems: urgency, intakePromoted: urgency, intakeHeld: urgency, intakeNeedsYou: urgency };
  const f = fixture(t, undefined, () => ({ url: URL_, token: TOKEN, events }));
  f.store.save(job());
  f.store.save(job({ state: 'waiting', reason: 'Question' }));
  f.store.save(job({ state: 'complete', reason: 'Merged', prUrls: [PR] }));
  f.store.save(job({ id: OTHER, taskId: 't2' }));
  f.store.save(job({ id: OTHER, taskId: 't2', state: 'complete', reason: 'No work' }));
  f.store.save(job({ id: '33333333-3333-4333-8333-333333333333', taskId: 't3' }));
  f.store.save(job({ id: '33333333-3333-4333-8333-333333333333', taskId: 't3', state: 'dismissed', reason: UNCONFIRMED }));
  f.store.record('dispatch.failed', 'Dispatch of APP-1 failed', { requestId: 'req-1', stage: 'queued', message: 'Deadline', state: 'failed' });
  f.store.record('provider.auth_expired', 'Sign in to Codex', { holdId: 'codex:1', state: 'held', jobs: ['APP-1'] });
  quotaCheck(f.store, '2026-01-01T02:00:00.000Z');
  f.store.savePlan(plan());
  f.store.savePlan(plan({ state: 'done' }));
  for (const outcome of ['triaged', 'promotion-failed', 'promoted', 'promotion-queued', 'needs-owner']) f.store.record('triage', `INB-1 ${outcome}`, { ticket: 'INB-1', outcome, ticketId: 'report-1', verdict: 'actionable' });
  assert.deepEqual(f.sent.map(s => [s.body.kind, s.body.urgency]), urgency === 'off' ? []
    : ['question', 'done', 'done', 'failure', 'failure', 'alert', 'fyi', 'done', 'fyi', 'failure', 'done', 'fyi', 'question'].map(kind => [kind, urgency]));
  if (urgency === 'off') assert.deepEqual(await f.notifier.test(), { ok: true }, 'the test button ignores the settings');
});

test('a report waiting for the owner follows its own setting, and a run waiting on a question still follows Run needs you', t => {
  const f = fixture(t, undefined, () => ({ url: URL_, token: TOKEN, events: { ...DEFAULTS, needsYou: 'now', intakeNeedsYou: 'off' } }));
  f.store.record('triage', 'INB-1 needs the owner: questionable URL', { ticket: 'INB-1', outcome: 'needs-owner', ticketId: 'report-1', reason: 'questionable URL' });
  f.store.record('thread.needs_input', 'APP-1 asks a question', { requestId: 'req-1', threadId: 'th', ticketKey: 'APP-1' });
  assert.deepEqual(f.sent.map(s => [s.body.kind, s.body.urgency, s.body.title]), [['question', 'now', 'APP-1 asks a question']]);
});

test('the test button posts one fyi item now and reports each outcome without the token', async t => {
  const replies: (() => Response)[] = [() => new Response('{}'), () => new Response('', { status: 503 }), () => { throw new Error(`connect failed for ${URL_} with Bearer ${TOKEN}`); }];
  const f = fixture(t, async () => replies.shift()!());
  assert.deepEqual(await f.notifier.test(), { ok: true });
  const { dedupeKey, ...item } = f.sent[0]!.body;
  assert.deepEqual(item, { kind: 'fyi', urgency: 'now', title: 'Test notification from Forge' });
  assert.ok(Number.isFinite(Date.parse(dedupeKey.replace(/^t3-factory:test:/, ''))), dedupeKey);
  assert.deepEqual(await f.notifier.test(), { ok: false, status: 503, message: 'Cowtail item post returned HTTP 503' });
  const failed = await f.notifier.test();
  assert.equal(failed.ok, false);
  assert.doesNotMatch(JSON.stringify(failed), new RegExp(`${TOKEN}|cowtail\\.example\\.com`));
  const off = fixture(t, undefined, () => undefined);
  assert.deepEqual(await off.notifier.test(), { ok: false, reason: 'not-configured' });
  assert.deepEqual(off.sent, []);
});

test('a rejected post leaves the store write standing and logs one scrubbed error', async t => {
  const logged: string[] = [], failure = Promise.withResolvers<void>();
  t.mock.method(console, 'log', (line: string) => { if (line.includes('cowtail-error')) { logged.push(line); failure.resolve(); } });
  const f = fixture(t, async () => { throw new Error(`connect failed for https://cowtail.example.com with Bearer ${TOKEN}`); });
  f.store.save(job());
  f.store.save(job({ state: 'waiting', reason: 'Question' }));
  assert.equal(f.store.job(job().id)?.state, 'waiting');
  assert.equal(f.sent.length, 1);
  await failure.promise;
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /\[redacted URL\].*\[redacted\]/);
  assert.doesNotMatch(logged[0]!, new RegExp(`${TOKEN}|cowtail\\.example\\.com`));
});

test('without Cowtail settings a run that needs the owner posts nothing', t => {
  const f = fixture(t, undefined, () => cowtailSettings({}, undefined));
  f.store.save(job());
  f.store.save(job({ state: 'waiting', reason: 'Question', prUrls: [PR] }));
  assert.deepEqual(f.sent, []);
});

test('Cowtail turns on with both its URL and token, stays off with neither, and names the missing one', t => {
  setEnv(t, 'COWTAIL_TOKEN', undefined);
  const base = createTestConfig('/unused', '/unused');
  const parse = (url: string | undefined, token: string | undefined) => {
    setEnv(t, 'COWTAIL_TOKEN', token);
    return configSchema.safeParse({ ...base, ...url ? { cowtail: { url } } : {} });
  };
  assert.deepEqual(parse('https://cowtail.example.com', TOKEN).data?.cowtail, { url: 'https://cowtail.example.com', events: DEFAULTS });
  process.env.COWTAIL_TOKEN = TOKEN;
  assert.equal(configSchema.safeParse({ ...base, cowtail: { url: URL_, events: { finished: 'loud' } } }).success, false);
  assert.deepEqual(configSchema.parse({ ...base, cowtail: { url: URL_, events: { finished: 'off' } } }).cowtail?.events, { ...DEFAULTS, finished: 'off' });
  assert.equal(parse(undefined, undefined).data?.cowtail, undefined);
  assert.match(parse('https://cowtail.example.com', undefined).error!.message, /needs COWTAIL_TOKEN/);
  assert.match(parse(undefined, TOKEN).error!.message, /needs cowtail\.url/);
});

test('a delivery choice saved from Settings lands in config.jsonc', t => {
  const example = createTestConfig('/unused', '/unused'), file = join(createTempDir(t), 'config.jsonc');
  setEnv(t, 'COWTAIL_TOKEN', TOKEN);
  writeFileSync(file, JSON.stringify({ ...example, cowtail: { url: URL_ } }));
  const base = loadConfig(file);
  saveSettings({ base, config: { ...base, cowtail: { ...base.cowtail!, events: { ...base.cowtail!.events, quotaHold: 'now' } } } }, file);
  assert.deepEqual(loadConfig(file).cowtail?.events, { ...DEFAULTS, quotaHold: 'now' });
  assert.match(readFileSync(file, 'utf8'), /"quotaHold": "now"/);
});

test('a report failing twice for the same reason posts once; another reason posts again', t => {
  const f = fixture(t);
  const failed = (reason: string) => f.store.record('triage', `INB-1 triage error: ${reason}`, { ticket: 'INB-1', outcome: 'error', reason, ticketId: 'report-1', inboxId: 'inbox', projectId: 'p', project: 'App' });
  failed('Kanvil request failed (HTTP 403, insufficient_scope)');
  failed('Kanvil request failed (HTTP 403, insufficient_scope)');
  failed('Kanvil connection failed');
  const [first, second, third] = f.sent.map(s => s.body.dedupeKey);
  assert.equal(first, second);
  assert.notEqual(first, third);
});

test('an inbox held because the tracker refuses writes posts one intake problem', t => {
  const f = fixture(t);
  f.store.record('triage.hold', 'Inbox INB triage held: Kanvil request failed (HTTP 403, insufficient_scope)', { holdId: 'tracker:inbox:2026-01-01T03:00:00.000Z', reason: 'Kanvil request failed (HTTP 403, insufficient_scope)', state: 'held', inboxId: 'inbox', cause: 'tracker' });
  assert.deepEqual(f.sent.map(s => [s.body.kind, s.body.urgency]), [['failure', 'today']]);
});

test('provider auth sends one immediate Cowtail alert per outage instead of individual failures', async t => {
  const f = providerFailureFixture(t), { sent, notifier } = fixture(t);
  f.store.onEvent = notifier.notify;
  f.fail(3); f.fail(4);
  await f.tick();
  await f.tick();
  assert.deepEqual(sent.map(s => [s.body.kind, s.body.urgency]), [['alert', 'now']]);
  assert.match(sent[0].body.title, /codex/i);
  assert.match(sent[0].body.body, /FIX-3.*FIX-4/);
  assert.match(sent[0].body.dedupeKey, /provider.auth_expired:codex/);
});

test('a later sign-in outage has a new Cowtail dedupe key even for the same provider', async t => {
  const f = providerFailureFixture(t), { sent, notifier } = fixture(t);
  f.store.onEvent = notifier.notify;
  f.fail(3);
  await f.tick();
  f.failedProvider.auth.status = 'authenticated';
  f.failedProvider.checkedAt = new Date().toISOString();
  await f.tick();
  f.failedProvider.auth.status = 'unauthenticated';
  f.fail(4);
  await f.tick();
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].body.dedupeKey, sent[1].body.dedupeKey);
  assert.equal(sent[1].body.body, 'Paused jobs: FIX-4');
});
