import { projectRuns, v2Thread } from './v2-fixture.ts';
import { T3 } from '../src/t3/clients.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readStatus, readCachedStatus, log, refreshQuota } from '../src/scheduler.ts';
import { readModelQuota } from '../src/models.ts';
import { dispatchFixture, serviceFixture, deferred } from './dispatch-fixture.ts';
import { cycle } from '../src/scheduler.ts';
import { ReadContext } from '../src/read-context.ts';
import type { GitHub } from '../src/github-client.ts';
import { Store, type Job } from '../src/store.ts';

for (const workKind of ['upstream', 'chains', 'tickets'] as const) test(`${workKind} check failure recovers in its own persisted domain`, async t => {
  const f = serviceFixture(t);
  f.c.enabled = false; f.c.upstream = { enabled: true, promptFile: f.c.factorySkill, checkMinutes: 360 };
  writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  const shell = f.t3.shell.bind(f.t3);
  let refused = true;
  t.mock.method(f.t3, 'shell', async () => {
    if (refused) throw new Error('ECONNREFUSED fixture T3 shell');
    return shell();
  });
  const key = workKind === 'upstream' ? 'upstreamDecision' : workKind === 'chains' ? 'chainDecision' : 'lastDecision';
  await assert.rejects(f.internal.pass({}, 'fixture', 0, workKind, 'codex'), /ECONNREFUSED/);
  assert.equal(readStatus(f.c, f.store).decision?.reason, 'error');
  refused = false;
  const recovered = await f.internal.pass({}, 'fixture', 0, workKind, 'codex');
  assert.notEqual(readStatus(f.c, f.store).decision?.reason, 'error', 'a successful check must retire its recovered refusal');
  assert.equal(JSON.parse(f.store.get(key)!).origin.workKind, workKind);
  assert.equal(JSON.parse(f.store.get(key)!).reason, recovered.reason);
  assert.ok(f.store.events().some(event => event.kind === 'decision' && /ECONNREFUSED/.test(event.text)), 'recovery retains historical evidence');
  assert.equal(f.launches.length, 0);
});

test('unrelated workers cannot clear a failure or replace a manual outcome', async t => {
  const f = serviceFixture(t);
  const manual = await f.internal.pass({ manual: true, model: 'sol', ticket: 'FIX-1' }, 'fixture', 0);
  assert.equal(manual.reason, 'dispatched');
  const shell = f.t3.shell.bind(f.t3);
  t.mock.method(f.t3, 'shell', async () => { throw new Error('fixture upstream offline'); });
  await assert.rejects(f.internal.pass({}, 'fixture', 0, 'upstream', 'codex'), /offline/);
  t.mock.method(f.t3, 'shell', shell);
  for (const [kind, driver] of [['upstream', 'claudeAgent'], ['chains', 'codex'], ['tickets', 'codex']]) {
    await f.internal.pass({}, 'fixture', 0, kind, driver);
    assert.equal(readStatus(f.c, f.store).decision?.message, 'fixture upstream offline');
  }
  await f.internal.pass({}, 'fixture', 0, 'upstream', 'codex');
  assert.equal(readStatus(f.c, f.store).decision?.ticket, manual.ticket);
  assert.equal(readStatus(f.c, f.store).decision?.reason, manual.reason);
});

test('a fresh manual check recovers a failed manual outcome', async t => {
  const f = serviceFixture(t);
  await assert.rejects(f.internal.pass({ manual: true, model: 'missing' }, 'fixture', 0), /Unknown model/);
  assert.equal(readStatus(f.c, f.store).decision?.reason, 'error');
  const recovered = await f.internal.pass({ manual: true, model: 'sol', ticket: 'FIX-1' }, 'fixture', 0);
  assert.equal(recovered.reason, 'dispatched');
  assert.equal(readStatus(f.c, f.store).decision?.reason, 'dispatched');
});

for (const olderFails of [true, false]) test(`stale upstream completion cannot overwrite a newer check: olderFails=${olderFails}`, async t => {
  const f = serviceFixture(t), entered = deferred(), release = deferred();
  const shell = f.t3.shell.bind(f.t3);
  let reads = 0;
  t.mock.method(f.t3, 'shell', async () => {
    if (++reads === 1) {
      entered.resolve(); await release.promise;
      if (olderFails) throw new Error('older refused read');
    } else if (!olderFails) throw new Error('newer refused read');
    return shell();
  });
  const older = f.internal.pass({}, 'fixture', 0, 'upstream', 'codex');
  const settled = olderFails ? assert.rejects(older, /older refused/) : older;
  try {
    await entered.promise;
    const newer = f.internal.pass({}, 'fixture', 0, 'upstream', 'codex');
    if (!olderFails) await assert.rejects(newer, /newer refused/);
    else await newer;
  } finally { release.resolve(); await settled; }
  assert.equal(readStatus(f.c, f.store).decision?.reason === 'error', !olderFails);
  if (olderFails) assert.ok(f.store.events().some(event => /older refused/.test(event.text)));
});

for (const legacy of ['transport', 'unknown', 'manual']) test(`legacy ${legacy} decision stays truthful across restart and fresh checks`, async t => {
  const f = serviceFixture(t);
  const saved = legacy === 'manual'
    ? { reason: 'dispatched', ticket: 'FIX-99', at: '2026-01-01T00:00:00.000Z' }
    : { reason: 'error', message: legacy === 'transport' ? 't3.shell failed after 118ms: TypeError: fetch failed; caused by [ECONNREFUSED]: fixture offline' : 'fixture unknown failure', at: '2026-01-01T00:00:00.000Z' };
  f.store.decide(saved);
  f.store.close();
  let restarted = new Store(f.c.stateDir); f.internal.store = restarted;
  assert.deepEqual(readStatus(f.c, restarted).decision, saved, 'restart and elapsed time alone prove no recovery');
  t.mock.method(f.t3, 'shell', async () => { throw new Error('fixture still offline'); });
  await assert.rejects(f.internal.pass({}, 'fixture', 0, 'upstream', 'codex'), /still offline/);
  assert.equal(readStatus(f.c, restarted).decision?.reason, 'error');
  restarted.close(); restarted = new Store(f.c.stateDir); f.internal.store = restarted;
  assert.equal(readStatus(f.c, restarted).decision?.reason, 'error', 'scoped failures also survive restart');
  t.mock.method(f.t3, 'shell', async () => ({ threads: [], projects: [] }));
  const recovered = await f.internal.pass({}, 'fixture', 0, 'upstream', 'codex');
  assert.equal(readStatus(f.c, restarted).decision?.reason, legacy === 'transport' ? recovered.reason : saved.reason);
  if (legacy === 'manual') assert.equal(readStatus(f.c, restarted).decision?.ticket, 'FIX-99');
  if (legacy === 'transport') assert.ok(restarted.events().some(event => /118ms/.test(event.text)));
});

for (const held of ['read', 'launch']) test(`independent manual dispatch completes while another ${held} is held`, async t => {
  const f = serviceFixture(t), { internal } = f;
  f.c.concurrency.codex = 2; writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  f.tasks.push(f.task('second', 3, 'todo'));
  const entered = deferred(), release = deferred();
  let first = true;
  if (held === 'read') f.hooks.quota = async refresh => { if (refresh && first) { first = false; entered.resolve(); await release.promise; } };
  else t.mock.method(f.t3, 'launch', async (command: any) => {
    f.launches.push(command);
    if (command.title === 'Factory: FIX-1') { entered.resolve(); await release.promise; }
    return {};
  });
  const a = internal.handle({ type: 'dispatch', options: { ticket: 'FIX-1', model: 'sol' } });
  let b: Promise<any> | undefined;
  try {
    await entered.promise;
    b = internal.handle({ type: 'dispatch', options: { ticket: 'FIX-3', model: 'sol' } });
    const result = await Promise.race([b, delay(1500, undefined, { ref: false })]);
    assert.equal(result?.data.reason, 'dispatched', 'ticket B must finish while ticket A remains held');
    assert.ok(f.launches.some((command: any) => command.title === 'Factory: FIX-3'));
    const work = (await internal.handle({ type: 'health' })).data;
    assert.ok(work.active || work.operations?.length, 'health retains visibility of the held operation');
  } finally {
    release.resolve(); await Promise.allSettled([a, b]);
    clearTimeout(internal.timer); clearTimeout(internal.statusTimer);
    await internal.idle;
  }
});

test('simultaneous requests for the same ticket submit exactly one launch', async t => {
  const f = serviceFixture(t), { internal } = f;
  try {
    const results = await Promise.all([1, 2].map(() => internal.handle({ type: 'dispatch', options: { ticket: 'FIX-1', model: 'sol' } })));
    assert.equal(results.filter(r => r.data.reason === 'dispatched').length, 1);
    assert.equal(f.launches.length, 1);
    assert.equal(f.store.jobs().filter(j => !['complete', 'dismissed'].includes(j.state)).length, 1);
  } finally { clearTimeout(internal.timer); clearTimeout(internal.statusTimer); await internal.idle; }
});

for (const manual of [true, false]) test(`connection preflight failure leaves no launch reservation: manual=${manual}`, async t => {
  const f = dispatchFixture(t);
  writeFileSync(f.c.runtime.credentialFile, JSON.stringify({ token: 'fixture-token' }));
  t.mock.method(f.t3, 'socketUrl', async () => { throw new Error('Fixture connection preflight failed'); });
  t.mock.method(f.t3, 'launch', T3.prototype.launch);
  if ('prepareLaunch' in f.t3) t.mock.method(f.t3, 'prepareLaunch', T3.prototype.prepareLaunch);
  if (manual) await assert.rejects(f.run(), /Fixture connection preflight failed/);
  else assert.equal((await f.run('auto', false)).reason, 'watching-streams');
  assert.equal(f.launches.length, 0, 'a failed read-only prerequisite must never submit a launch');
  assert.equal(f.store.jobs().length, 0, 'a failed connection cannot retain ticket or execution ownership');
});

test('status keeps recent history bounded and never loads historical prompts', async t => {
  const f = dispatchFixture(t);
  await f.run();
  const base = f.store.jobs()[0];
  for (let i = 0; i < 25; i++) f.store.archiveJob({ ...base, id: `history-${i}`, threadId: `thread-${i}`, state: 'complete', completedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(), command: { initialMessage: { text: 'x'.repeat(100_000) } } });
  t.mock.method(f.store, 'history', () => { assert.fail('status must not materialize the entire history'); });
  const status = readStatus(f.c, f.store);
  assert.equal(status.recent.length, 15);
  assert.equal(status.recent[0].id, 'history-24');
  assert.ok(status.recent.every((job: any) => !('command' in job)));
});

test('status lists live runs and the last 30 finished ones from the state index, never dismissed runs', t => {
  const f = dispatchFixture(t), job: Job = { id: '', kind: 'ticket', projectId: 'FIX', taskId: null, ticketKey: 'FIX-1', threadId: '', messageId: 'm', createdAt: new Date().toISOString(), state: 'dismissed', reason: 'Fixture', lastPersonalActivity: null, reportPath: '', prUrls: [], completedAt: null };
  f.store.db.exec('BEGIN');
  for (let i = 0; i < 1000; i++) f.store.save({ ...job, id: `dismissed-${i}`, threadId: `d-${i}` });
  for (let i = 0; i < 40; i++) f.store.save({ ...job, id: `complete-${i}`, threadId: `c-${i}`, state: 'complete' });
  for (const state of ['dispatching', 'running', 'waiting'] as const) f.store.save({ ...job, id: state, threadId: state, state });
  f.store.db.exec('COMMIT');
  const prepared = t.mock.method(f.store.db, 'prepare');
  const status = readStatus(f.c, f.store);
  assert.deepEqual(status.jobs.slice(0, 3).map(j => j.id), ['dispatching', 'running', 'waiting']);
  assert.deepEqual(status.jobs.slice(3).map(j => j.id), Array.from({ length: 30 }, (_, i) => `complete-${i + 10}`), 'the 30 newest finished runs, oldest first');
  assert.deepEqual(f.store.activeJobs().map(j => j.id), ['dispatching', 'running', 'waiting']);
  const sql = prepared.mock.calls.map(call => call.arguments[0]).find(sql => sql.includes('WHERE state IN'));
  const plan = f.store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail).join('; ');
  assert.match(plan, /USING INDEX jobs_state/);
});

test('status revisions track source writes and rebuild only the affected sections', t => {
  const f = dispatchFixture(t), writer = new Store(f.c.stateDir);
  t.after(() => writer.close());
  const before = readCachedStatus(f.c, f.store);
  const events = t.mock.method(f.store, 'events');
  const active = t.mock.method(f.store, 'activeJobs');
  const plans = t.mock.method(f.store, 'plans');
  const rows = t.mock.method(f.store, 'sessionTickets');
  writer.set('sessionTickets:at', '2026-01-01T00:00:00Z');
  const updated = readCachedStatus(f.c, f.store, before);
  assert.equal(updated.status.sessionTickets.at, '2026-01-01T00:00:00Z');
  assert.equal(rows.mock.callCount(), 0, 'a timestamp change reads no ticket rows');
  assert.equal(updated.status.sessionTickets.rows, before.status.sessionTickets.rows);
  writer.set('unused-status-fixture', '1');
  assert.equal(readCachedStatus(f.c, f.store, updated).status, updated.status);
  writer.record('fixture', 'journal changed');
  const after = readCachedStatus(f.c, f.store, before);
  assert.equal(after.status.journal[0].text, 'journal changed');
  assert.equal(after.status.plans, before.status.plans);
  assert.equal(after.status.jobs, before.status.jobs);
  assert.equal(events.mock.callCount(), 1);
  assert.equal(active.mock.callCount(), 0);
  assert.equal(plans.mock.callCount(), 0);

  const initial = { id: 'fixture', taskId: null, kind: 'ticket', state: 'running' };
  const statements: [string, string[]][] = [
    [`INSERT INTO jobs VALUES('fixture', NULL, '${JSON.stringify(initial)}')`, ['jobs']],
    ["UPDATE jobs SET data=json_set(data, '$.lastExecutionAt', 'new') WHERE id='fixture'", ['jobs']],
    ["INSERT INTO job_history VALUES('old', '{}')", ['recent', 'sessionTickets']],
    ["INSERT INTO plans VALUES('plan', '{}')", ['epics', 'plans', 'sessionTickets', 'triageResults']],
    ["INSERT INTO session_tickets VALUES('task', '{}')", ['sessionTickets']],
    ["INSERT INTO session_threads VALUES('thread', '{}')", ['sessionTickets']],
    ["INSERT INTO cleanup_actions VALUES('action', '{}')", ['cleanupRevision']],
    ["INSERT INTO events(time,kind,text,data) VALUES('', 'triage', '', '{}')", ['journal', 'triageResults']],
  ];
  const assertTokens = (write: () => void, expected: string[]) => {
    const old = f.store.statusRevisions();
    write();
    const next = f.store.statusRevisions();
    assert.deepEqual(Object.keys(next).filter(key => old[key] !== next[key]).sort(), expected.sort());
  };
  for (const [sql, expected] of statements) assertTokens(() => writer.db.exec(sql), expected);
  const metadata: Record<string, string[]> = {
    ticketKeyRevision: ['ticketKeyRevision'], serviceWork: ['work'], streams: ['streams'],
    lastDecision: ['decision'], chainDecision: ['decision'], upstreamDecision: ['decision'], upNext: ['upNext'],
    planOrder: ['epics', 'plans'], epics: ['epics'], epicDetailsRevision: ['epicDetailsRevision'], epicsError: ['epicsError'],
    triageStreams: ['triageStreams'], triageDecision: ['triageDecision'], triageReports: ['triageReports'], triagePromoted: ['triageResults'],
    sessionCatalog: ['sessionTickets'], 'sessionTickets:error': ['sessionMeta'],
    'upstreamCheckedAt:repo': ['upstreams'], 'upstreamReviewed:repo': ['upstreams'], 'upstreamLatest:repo': ['upstreams'],
    'upstreamCandidate:repo': ['upstreams'], 'upstreamCheckError:repo': ['upstreams'], 'repairWatch:project:ci': ['repairs'],
    'discoveryLast:project': ['discovery'], 'discoveryAfter:project': ['discovery'],
    cleanupCatalog: ['cleanupRevision'], cleanupCatalogRefresh: ['cleanupRevision'],
    unrelated: [],
  };
  for (const [key, expected] of Object.entries(metadata)) assertTokens(() => writer.set(key, '1'), expected);
  assertTokens(() => writer.set('serviceWork', '1'), []);
});

test('filtered status queries use indexes', t => {
  const f = dispatchFixture(t), reader = new Store(f.c.stateDir);
  t.after(() => reader.close());
  const prepare = t.mock.method(reader.db, 'prepare');
  readStatus(f.c, reader);
  const sql = prepare.mock.calls.map(call => call.arguments[0] as string).filter(query =>
    /SELECT .*FROM (jobs|job_history|plans|events|session_tickets)\b.*WHERE/.test(query));
  assert.ok(sql.length >= 10, sql.join('\n'));
  for (const query of sql) {
    const plan = reader.db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...Array(query.split('?').length - 1).fill(1)).map(row => row.detail).join('; ');
    assert.doesNotMatch(plan, /\bSCAN (jobs|job_history|plans|events|session_tickets)\b/, query);
  }
});

for (const lane of ['reconcile', 'inventory', 'automatic', 'upstream', 'workspace-cleanup', 'cleanup-inventory', 'session-tickets', 'quota-refresh']) test(`held ${lane} work cannot block dispatch or unrelated Stop`, async t => {
  const f = serviceFixture(t), entered = deferred(), release = deferred();
  const held = f.internal.enqueue(async () => { entered.resolve(); await release.promise; }, false, { reason: lane });
  let stops = 0;
  t.mock.method(f.t3, 'stop', async () => { stops++; });
  try {
    await entered.promise;
    const dispatch = f.internal.handle({ type: 'dispatch', options: { ticket: 'FIX-1', model: 'sol' } });
    const result = await Promise.race([dispatch, delay(1500, undefined, { ref: false })]);
    assert.equal(result?.data.reason, 'dispatched', 'background work cannot occupy a dispatch worker');
    const stopped = await f.internal.handle({ type: 'job-stop', jobId: result.data.jobId });
    assert.equal(stopped.code, 0); assert.equal(stops, 1);
    const health = (await f.internal.handle({ type: 'health' })).data;
    assert.ok(health.operations.some((operation: any) => operation.reason === lane));
    assert.equal(health.queueDepth, 0);
  } finally { release.resolve(); await held; }
});

test('automatic assignments prepare and launch independently within configured capacity', async t => {
  const f = dispatchFixture(t), entered = deferred(), release = deferred(), other = deferred();
  f.c.concurrency.codex = 2; writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  f.tasks.push(f.task('second', 3, 'todo'));
  let first = true;
  f.hooks.quota = async refresh => { if (refresh && first) { first = false; entered.resolve(); await release.promise; } };
  t.mock.method(f.t3, 'launch', async (command: any) => { f.launches.push(command); if (command.title === 'Factory: FIX-3') other.resolve(); });
  const run = f.run('auto', false);
  try {
    await entered.promise;
    const launched = await Promise.race([other.promise.then(() => true), delay(1500, false, { ref: false })]);
    assert.equal(launched, true, 'an automatic assignment cannot monopolize another available launch slot');
  } finally { release.resolve(); await run; }
  assert.equal(f.launches.length, 2);
});

test('racing automatic passes reserve the last provider slot exactly once', async t => {
  const f = dispatchFixture(t), both = deferred(), release = deferred();
  f.tasks.push(f.task('second', 3, 'todo'));
  let reads = 0;
  f.hooks.quota = async refresh => { if (refresh && ++reads <= 2) { if (reads === 2) both.resolve(); await release.promise; } };
  const runs = [1, 3].map(number => cycle(f.c, f.store, { ticket: `FIX-${number}` }, { runtime: f.t3, tracker: f.kanvil }));
  try { await both.promise; } finally { release.resolve(); await Promise.all(runs); }
  assert.equal(f.launches.length, 1);
  assert.equal(f.store.jobs().filter(job => job.state === 'dispatching').length, 1);
});

test('racing manual admissions respect the last shared label slot', async t => {
  const f = serviceFixture(t), both = deferred(), release = deferred();
  f.tasks.push(f.task('second', 3, 'todo')); f.c.projects[0].labelLimits = { med: 1 };
  writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  let reads = 0;
  f.hooks.quota = async refresh => { if (refresh && ++reads <= 2) { if (reads === 2) both.resolve(); await release.promise; } };
  const runs = [1, 3].map(number => f.internal.handle({ type: 'dispatch', options: { ticket: `FIX-${number}`, model: 'sol' } }));
  try { await both.promise; } finally { release.resolve(); await Promise.all(runs); }
  assert.equal(f.launches.length, 1);
  assert.ok((await Promise.all(runs)).some(result => result.data.reason === 'plan-started'));
});

test('a delayed web handoff uses the original receipt deadline without launching', async t => {
  const f = serviceFixture(t), id = '11111111-1111-4111-8111-111111111119';
  mkdirSync(join(f.c.stateDir, 'web-requests'), { recursive: true });
  writeFileSync(join(f.c.stateDir, 'web-requests', `${id}.json`), JSON.stringify({ id, state: 'running', input: {}, createdAt: new Date(Date.now() - 61_000).toISOString() }));
  const result = await f.internal.handle({ type: 'dispatch', options: { ticket: 'FIX-1', model: 'sol', requestId: id } });
  assert.equal(result.data.reason, 'manual-deadline-exceeded'); assert.equal(result.data.notLaunched, true);
  assert.equal(f.launches.length, 0); assert.equal(f.store.jobs().length, 0);
});

test('legacy uncertain requests cannot be resent under their original request ID', async t => {
  const f = serviceFixture(t), id = '11111111-1111-4111-8111-111111111118';
  mkdirSync(join(f.c.stateDir, 'web-requests'), { recursive: true });
  writeFileSync(join(f.c.stateDir, 'web-requests', `${id}.json`), JSON.stringify({ id, state: 'uncertain', input: {}, createdAt: new Date().toISOString() }));
  const result = await f.internal.handle({ type: 'dispatch', options: { ticket: 'FIX-1', model: 'sol', requestId: id } });
  assert.equal(result.data.uncertain, true); assert.equal(f.launches.length, 0); assert.equal(f.store.jobs().length, 0);
});

test('eligible tickets preserve provider failures instead of reporting no eligible ticket', async t => {
  const f = dispatchFixture(t);
  t.mock.method(f.t3, 'provider', async () => { throw Object.assign(new Error('Fixture provider unavailable'), { code: 'ECONNRESET' }); });
  const result = await f.run('auto');
  assert.equal(result.reason, 'no-ready-model'); assert.match(String(result.message), /Fixture provider unavailable/);
  assert.equal(result.eligible, 1); assert.equal(f.launches.length, 0);
});

test('shutdown drains an owned launch before closing clients and the ledger', async t => {
  const f = serviceFixture(t), entered = deferred(), release = deferred(), events: string[] = [];
  t.mock.method(f.t3, 'launch', async () => { entered.resolve(); await release.promise; events.push('launch-settled'); });
  const close = f.t3.close.bind(f.t3);
  t.mock.method(f.t3, 'close', async () => { events.push('client-closed'); await close(); });
  const run = f.internal.handle({ type: 'dispatch', options: { ticket: 'FIX-1', model: 'sol' } });
  await entered.promise;
  const stopping = f.service.stop();
  try { await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(events, []); }
  finally { release.resolve(); await run; await stopping; }
  assert.deepEqual(events, ['launch-settled', 'client-closed']);
});

test('an owned automatic launch cannot make another checking assignment survive shutdown', async t => {
  const f = serviceFixture(t), owned = deferred(), reading = deferred(), releaseOwned = deferred(), releaseRead = deferred();
  f.tasks.push(f.task('second', 3, 'todo')); f.c.concurrency.codex = 2;
  writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  let refreshes = 0;
  f.hooks.quota = async refresh => { if (refresh && ++refreshes === 2) { reading.resolve(); await releaseRead.promise; } };
  t.mock.method(f.t3, 'launch', async (command: any) => { f.launches.push(command); if (command.title === 'Factory: FIX-1') { owned.resolve(); await releaseOwned.promise; } });
  const run = f.internal.enqueue(() => f.internal.pass({}, 'automatic-fixture', 0), false);
  await Promise.all([owned.promise, reading.promise]);
  const stopping = f.service.stop();
  try {
    releaseRead.resolve();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(f.launches.length, 1, 'shutdown must cancel unowned assignments even while a sibling owns a launch');
  } finally { releaseRead.resolve(); releaseOwned.resolve(); await run; await stopping; }
  assert.equal(f.launches.length, 1);
});

for (const projectId of ['OTHER', 'FIX']) test(`final validation scopes event changes to relevant projects: ${projectId}`, async t => {
  const f = dispatchFixture(t), client = f.kanvil as any;
  Object.assign(client, { watching: true, connected: true });
  client.projectStreams.set('FIX', { connected: true, ready: Promise.withResolvers<void>() });
  f.hooks.quota = async refresh => { if (refresh) client.applyChange({ id: '99', projectId, ticketId: projectId === 'FIX' ? 'root' : 'changed', type: 'ticket.updated' }); };
  const result = await f.run();
  assert.equal(result.reason, projectId === 'FIX' ? 'ticket-changed-before-dispatch' : 'dispatched');
  assert.equal(f.launches.length, projectId === 'FIX' ? 0 : 1);
});

test('status stage bursts write serviceWork at most once a second without losing current operation progress', async t => {
  const f = serviceFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const writes: number[] = [];
  const set = f.store.set.bind(f.store);
  t.mock.method(f.store, 'set', (key: string, value: string) => { if (key === 'serviceWork') writes.push(Date.now()); set(key, value); });
  for (let n = 0; n < 50; n++) { f.internal.publishWork(); t.mock.timers.tick(20); }
  const last = Date.now();
  t.mock.timers.tick(1000);
  assert.ok(writes.every((at, i) => i === 0 || at - writes[i - 1] >= 1000), `writes at ${writes.map(at => at - writes[0]).join(', ')} ms`);
  assert.ok(writes.at(-1)! >= last, 'the last stage of the burst is persisted');
});

test('service validates its configured path independently of the CLI environment', async t => {
  const f = serviceFixture(t), other = join(f.dir, 'other-config.jsonc');
  writeFileSync(other, JSON.stringify({ ...f.c, enabled: false }));
  process.env.T3_FACTORY_CONFIG = other;
  const result = await f.internal.handle({ type: 'dispatch', options: { ticket: 'FIX-1', model: 'sol' } });
  assert.equal(result.data.reason, 'dispatched', 'the service must validate the path it actually loaded');
  assert.equal(f.launches.length, 1);
});

test('decision logging stays bounded without dropping the complete stored decision', t => {
  let output = '';
  t.mock.method(console, 'log', (value: string) => { output = value; });
  log('decision', { reason: 'no-ready-model', eligible: 0, skipped: Array.from({ length: 100 }, (_, number) => ({ key: `FIX-${number}`, reason: 'Held', ticket: { description: 'fixture-body'.repeat(1000) } })) });
  const event = JSON.parse(output);
  assert.equal(event.skippedCount, 100); assert.equal(event.skipped.length, 5);
  assert.ok(output.length < 1500); assert.doesNotMatch(output, /fixture-body/);
});

test('late session metadata writes preserve dismissal and consumption tombstones', t => {
  const f = dispatchFixture(t);
  const row = { taskId: 'session-ticket', projectId: 'FIX', key: 'FIX-1', number: 1, title: 'Old metadata', priority: 'high', status: 'todo', labels: [], createdAt: '2026-01-01', firstSeenAt: '2026-01-01', refreshedAt: '2026-01-01', sources: [] };
  f.store.saveSessionTicket(row);
  f.store.saveSessionTicket({ ...row, dismissedAt: '2026-01-02', consumed: { jobId: 'owned', at: '2026-01-02' } });
  f.store.saveSessionTicket({ ...row, title: 'New metadata' });
  const saved = f.store.sessionTicket(row.taskId)!;
  assert.equal(saved.title, 'New metadata'); assert.equal(saved.dismissedAt, '2026-01-02'); assert.equal(saved.consumed?.jobId, 'owned');
});

test('coalescing is per lane and a failed lane cannot block another lane', async t => {
  const f = serviceFixture(t), entered = deferred(), release = deferred();
  let blockedRuns = 0, independentRuns = 0;
  const blocked = async () => { blockedRuns++; if (blockedRuns === 1) { entered.resolve(); await release.promise; throw new Error('Fixture lane failure'); } };
  f.internal.runLane('held', blocked);
  try {
    await entered.promise;
    for (let n = 0; n < 20; n++) f.internal.runLane('held', blocked);
    f.internal.runLane('independent', async () => { independentRuns++; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(independentRuns, 1); assert.equal(blockedRuns, 1);
  } finally { release.resolve(); await f.internal.idle; }
  assert.equal(blockedRuns, 2, 'the held domain gets one follow-up despite the failure and wake burst');
});

test('unavailable automatic lanes leave unnamed manual starts and explicit chains independent', async t => {
  const f = serviceFixture(t);
  f.c.concurrency = { claude: 0, codex: 10, antigravity: 0 };
  f.c.models[0].automatic = false;
  f.c.upstream = { enabled: true, promptFile: f.c.factorySkill, checkMinutes: 60 };
  writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  const ticket = { id: 'root', key: 'FIX-1', title: 'Fixture', projectId: 'FIX', status: 'todo', priority: 'high', createdAt: '2026-01-01', difficulty: 'med' as const, automationReady: true, runnable: true, blockedBy: [], done: false };
  f.store.savePlan({ id: 'explicit-chain', createdAt: new Date().toISOString(), target: ticket, tickets: [], model: 'sol', overrideLimits: [], state: 'active' });
  for (let n = 3; n < 515; n++) { f.tasks.push({ ...f.task(`ready-${n}`, n, 'todo'), version: 1, readiness: { ready: true, reasons: [] } }); f.relations.push({ sourceTaskId: 'blocker', targetTaskId: `ready-${n}`, relationType: 'blocks' }); }
  const admissions: string[] = [], pass = f.internal.pass.bind(f.internal);
  t.mock.method(f.internal, 'pass', async (...args: any[]) => {
    if (args[3]) { admissions.push(`${args[3]}:${args[4]}`); return { reason: 'fixture' }; }
    return pass(...args);
  });
  for (const kind of ['tickets', 'upstream', 'chains']) f.internal.scheduleAdmissions('fixture', kind);
  await f.internal.idle;
  assert.deepEqual(admissions, ['chains:codex'], 'manual-only models and zero-capacity providers cannot start automatic RPC/inventory loops');
  f.store.savePlan({ ...f.store.plan('explicit-chain')!, state: 'cancelled' });
  const result = await f.internal.handle({ type: 'dispatch', options: { ticket: '', model: 'sol', dryRun: true, overrideLimits: ['idle', 'reserve'] } });
  assert.equal(result.data.reason, 'would-dispatch', 'the actual unnamed manual path remains available');
});

test('streamed thread counters do not restart all backend domains', async t => {
  const f = serviceFixture(t), wakes: string[] = [];
  let invalidations = 0;
  t.mock.method(f.internal, 'wake', (reason: string) => wakes.push(reason));
  t.mock.method(f.t3, 'invalidateShell', () => { invalidations++; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let emit!: (item: unknown) => void;
  t.mock.method(f.t3, 'subscribe', async (callback: typeof emit) => { emit = callback; });
  await f.t3.subscribeChanges((change) => f.internal.onRuntimeChange(change), new AbortController().signal);
  const thread = v2Thread({ id: 'streaming', status: 'running', activeRunId: 'run' });
  emit({ kind: 'thread.updated', thread }); t.mock.timers.tick(25);
  for (let n = 0; n < 100; n++) {
    emit({ kind: 'thread.updated', thread: { ...thread, updatedAt: new Date(n).toISOString(), itemCount: n, visibleItemCount: n, latestVisibleMessage: { text: `Token ${n}` }, lastVisitedAt: new Date(n).toISOString(), opens: n } });
    t.mock.timers.tick(25);
  }
  assert.deepEqual(wakes, ['t3'], 'streaming content and visit counters must not continuously restart expensive scheduling and collection');
  assert.equal(invalidations, 101, 'manual final reads must still see the latest shell');
  const waiting = { ...thread, status: 'waiting', pendingRuntimeRequest: { kind: 'user_input', createdAt: new Date().toISOString() } };
  emit({ kind: 'thread.updated', thread: waiting });
  t.mock.timers.tick(25);
  assert.deepEqual(wakes, ['t3', 't3'], 'a real run or human-request transition still wakes work immediately');
  emit({ kind: 'thread.removed', threadId: 'streaming' }); t.mock.timers.tick(25);
  emit({ kind: 'thread.updated', thread: waiting }); t.mock.timers.tick(25);
  assert.deepEqual(wakes, ['t3', 't3', 't3', 't3'], 'a removed thread keeps no wake identity, so its return is a change');
});

test('zero provider capacity still observes completed explicit chains without launching', async t => {
  const f = serviceFixture(t);
  f.c.concurrency = { claude: 0, codex: 0, antigravity: 0 };
  f.c.enabled = false; f.c.models[0].automatic = false;
  writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  f.tasks[0].status = 'done';
  const target = { id: 'root', key: 'FIX-1', title: 'Fixture', projectId: 'FIX', status: 'todo', priority: 'high', createdAt: '2026-01-01', difficulty: 'med' as const, runnable: true, blockedBy: [], done: false };
  f.store.savePlan({ id: 'completed-chain', createdAt: new Date().toISOString(), target, tickets: [], model: 'sol', overrideLimits: [], state: 'active' });
  f.internal.scheduleAdmissions('fixture', 'chains'); await f.internal.idle;
  assert.equal(f.store.plan('completed-chain')?.state, 'done');
  assert.equal(f.launches.length, 0); assert.equal(f.store.jobs().length, 0);
});

test('a chain overriding provider limits advances on a provider set to Off', async t => {
  const f = serviceFixture(t);
  f.c.concurrency = { claude: 10, codex: 0, antigravity: 0 };
  f.c.enabled = false; f.c.models[0].automatic = false;
  writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  const target = { id: 'root', key: 'FIX-1', title: 'Fixture', projectId: 'FIX', status: 'todo', priority: 'high', createdAt: '2026-01-01', difficulty: 'med' as const, automationReady: true, runnable: true, blockedBy: [], done: false };
  f.store.savePlan({ id: 'override-chain', createdAt: new Date().toISOString(), target, tickets: [], model: 'sol', overrideLimits: ['providers'], state: 'active' });
  f.internal.scheduleAdmissions('fixture', 'chains'); await f.internal.idle;
  assert.equal(f.launches.length, 1);
});

test('fallback maintenance continues without admission and is not postponed by thread wakes', async t => {
  const f = serviceFixture(t), reasons: string[] = [];
  f.c.enabled = false; f.c.concurrency = { claude: 0, codex: 0, antigravity: 0 }; f.c.models[0].automatic = false; f.c.pollSeconds = 15;
  writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c)); f.internal.pollSeconds = 15;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const wake = f.internal.wake.bind(f.internal), runLane = f.internal.runLane.bind(f.internal);
  t.mock.method(f.internal, 'wake', (reason: string) => { reasons.push(reason); wake(reason); });
  t.mock.method(f.internal, 'runLane', (name: string, work: () => Promise<void>) => { if (/^(tickets|chains|upstream):/.test(name)) runLane(name, work); });
  t.mock.method(f.internal, 'pass', async () => { assert.fail('unavailable admission must not be needed to schedule maintenance'); });
  f.internal.wake('start'); await f.internal.idle;
  for (let n = 0; n < 14; n++) { t.mock.timers.tick(1000); f.internal.wake('t3'); await f.internal.idle; }
  t.mock.timers.tick(1000); await f.internal.idle;
  assert.equal(reasons.filter(reason => reason === 'timer').length, 1, 'manual-only startup still needs its own fallback timer');
  t.mock.timers.tick(15000); await f.internal.idle;
  assert.equal(reasons.filter(reason => reason === 'timer').length, 2, 'fallback must rearm independently of successful admissions');
  f.c.pollSeconds = 30; writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  f.internal.onConfigChange('config.jsonc'); await f.internal.idle;
  t.mock.timers.tick(15000); await f.internal.idle;
  assert.equal(reasons.filter(reason => reason === 'timer').length, 2, 'configuration edits must replace the previous cadence');
  t.mock.timers.tick(15000); await f.internal.idle;
  assert.equal(reasons.filter(reason => reason === 'timer').length, 3);
});

test('manual Codex dispatch does not read activity for an idle rule it never enforces', async t => {
  const f = dispatchFixture(t);
  f.threads.push(v2Thread({ id: 'personal', projectId: 'FIX', providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'fixture-sol' }, status: 'completed', activeRunId: null, updatedAt: new Date().toISOString() }));
  t.mock.method(f.t3, 'detail', async () => { assert.fail('waived idle checks cannot block a manual dispatch on unrelated conversation reads'); });
  const result = await f.run();
  assert.equal(result.reason, 'dispatched');
});

test('a runtime without quota reporting admits up to its provider slot limit', async t => {
  const f = dispatchFixture(t);
  f.c.concurrency.codex = 2;
  f.tasks.splice(0, f.tasks.length, ...[1, 2, 3].map(n => f.task(`task-${n}`, n, 'todo')));
  f.relations.length = 0;
  writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  const { usageLimits, ...provider } = f.provider();
  const runtime = new Proxy(f.t3, { get(target, key) {
    if (key === 'provider') return undefined;
    if (key === 'providers') return async () => [provider];
    if (key === 'peekProvider') return () => provider;
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const start = (n: number) => cycle(f.c, f.store, { manual: true, model: 'sol', ticket: `FIX-${n}` }, { runtime, tracker: f.kanvil });
  for (const n of [1, 2]) await assert.doesNotReject(async () => assert.equal((await start(n)).reason, 'dispatched'), 'a free provider slot admits a run without quota');
  assert.match(String((await start(3)).message), /provider-running/);
  assert.equal(f.launches.length, 2);
});

test('an agent Codex dispatch waits for the idle rule a manual one waives', async t => {
  const f = dispatchFixture(t);
  f.threads.push(v2Thread({ id: 'personal', projectId: 'FIX', providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'fixture-sol' }, status: 'completed', activeRunId: null, updatedAt: new Date().toISOString(), latestUserMessageAt: new Date().toISOString() }));
  t.mock.method(f.t3, 'detail', async () => ({ messages: [], responses: [] }));
  const result = await cycle(f.c, f.store, { manual: true, agent: true, model: 'sol', ticket: 'FIX-1' }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(result.reason, 'plan-started', 'held by the idle rule, the request waits as a queued run');
  assert.equal(f.launches.length, 0);
});

test('an agent chain start keeps the idle rule for the launches it starts at once', async t => {
  const f = dispatchFixture(t);
  f.tasks[1].status = 'todo';
  f.threads.push(v2Thread({ id: 'personal', projectId: 'FIX', providerInstanceId: 'codex', modelSelection: { instanceId: 'codex', model: 'fixture-sol' }, status: 'completed', activeRunId: null, updatedAt: new Date().toISOString(), latestUserMessageAt: new Date().toISOString() }));
  t.mock.method(f.t3, 'detail', async () => ({ messages: [], responses: [] }));
  const result = await cycle(f.c, f.store, { manual: true, agent: true, model: 'sol', ticket: 'FIX-1', chain: 'all' }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(result.reason, 'plan-started');
  assert.equal(f.launches.length, 0, 'the runnable blocker waits for idle time');
});

test('warm unnamed selection uses prepared queue hints and validates only the selected ticket', async t => {
  const f = dispatchFixture(t);
  const { inventory, upNext } = await import('../src/scheduler.ts');
  const queue = await inventory(f.c, f.kanvil, projectRuns(f.threads), [], f.store);
  f.store.set('upNext', JSON.stringify(upNext(f.c, f.store, queue)));
  t.mock.method(f.kanvil, 'tasks', async () => { assert.fail('warm unnamed starts must not rescan project inventories'); });
  const result = await cycle(f.c, f.store, { manual: true, model: 'sol', ticket: '' }, { runtime: f.t3, tracker: f.kanvil, backgroundInventory: true });
  assert.equal(result.reason, 'dispatched');
  assert.equal(result.ticket, 'FIX-1');
  assert.equal(f.launches.length, 1);
});

for (const manual of [true, false]) test(`standalone passes refresh persisted hints before selecting new work: manual=${manual}`, async t => {
  const f = dispatchFixture(t), { inventory, upNext } = await import('../src/scheduler.ts');
  f.tasks[0].status = 'done';
  f.store.set('upNext', JSON.stringify(upNext(f.c, f.store, await inventory(f.c, f.kanvil, [], [], f.store))));
  f.tasks[0].status = 'todo';
  const result = await cycle(f.c, f.store, manual ? { manual: true, model: 'sol', ticket: '' } : {}, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(result.reason, 'dispatched');
  assert.equal(f.store.jobs()[0].ticketKey, 'FIX-1', 'newly eligible tickets must beat discovery and cannot be hidden by an old empty projection');
});

test('an upstream admission cannot erase the background inventory used by unnamed starts', async t => {
  const f = dispatchFixture(t), { inventory, upNext } = await import('../src/scheduler.ts');
  const catalogue = JSON.stringify(upNext(f.c, f.store, await inventory(f.c, f.kanvil, [], [], f.store)));
  f.store.set('upNext', catalogue);
  await cycle(f.c, f.store, {}, { runtime: f.t3, tracker: f.kanvil, workKind: 'upstream', backgroundInventory: true });
  assert.equal(f.store.get('upNext'), catalogue, 'only the background inventory publisher may replace its catalogue');
  const result = await cycle(f.c, f.store, { manual: true, model: 'sol', ticket: '' }, { runtime: f.t3, tracker: f.kanvil, backgroundInventory: true });
  assert.equal(result.reason, 'dispatched', 'the next unnamed start must still find its prepared ticket');
  assert.equal(result.ticket, 'FIX-1');
});

test('prepared admission reads label occupancy once instead of reloading jobs for every queued ticket', async t => {
  const f = dispatchFixture(t), { inventory, upNext } = await import('../src/scheduler.ts');
  for (let i = 3; i < 203; i++) f.tasks.push(f.task(`queued-${i}`, i, 'todo'));
  f.store.set('upNext', JSON.stringify(upNext(f.c, f.store, await inventory(f.c, f.kanvil, [], [], f.store))));
  let reads = 0; const summaries = f.store.jobSummaries.bind(f.store);
  t.mock.method(f.store, 'jobSummaries', () => { reads++; return summaries(); });
  const result = await cycle(f.c, f.store, {}, { runtime: f.t3, tracker: f.kanvil, backgroundInventory: true, deferReconcile: true, deferCleanup: true });
  assert.equal(result.reason, 'dispatched');
  assert.ok(reads <= 20, `200 extra hints must not amplify ledger reads; observed ${reads}`);
  assert.equal(f.launches.length, 1);
});

test('background inventory indexes an immutable shell instead of rescanning it per candidate', async t => {
  const f = dispatchFixture(t), { inventory } = await import('../src/scheduler.ts');
  for (let i = 3; i < 43; i++) f.tasks.push(f.task(`indexed-${i}`, i, 'todo'));
  const thread = v2Thread({ projectId: 'FIX', title: 'Unrelated session', branch: null }); Object.freeze(thread.lineage); Object.freeze(thread);
  let scans = 0;
  const threads = new Proxy(projectRuns(Object.freeze([thread])), { get(target, property, receiver) { if (property === '0') scans++; return Reflect.get(target, property, receiver); } });
  const queue = await inventory(f.c, f.kanvil, threads, [], f.store);
  assert.equal(queue.ready.length, 41);
  assert.ok(scans <= 4, `candidate count must not amplify full-shell scans; observed ${scans}`);
});

test('inventory reads repository artifacts once and only for surviving candidates', async t => {
  const f = dispatchFixture(t), { inventory } = await import('../src/scheduler.ts');
  const log = join(f.dir, 'reads');
  writeFileSync(log, '');
  for (const name of ['git', 'gh']) {
    writeFileSync(join(f.dir, name), `#!/bin/sh\necho ${name} >> '${log}'\n${name === 'gh' ? 'echo "[]"' : 'exec /usr/bin/git "$@"'}\n`, { mode: 0o755 });
  }
  f.tasks[1].status = 'in_progress';
  const read = () => inventory(f.c, f.kanvil, [], [], f.store);
  assert.deepEqual((await read()).skipped[0].blockedBy, ['blocker']);
  assert.equal(readFileSync(log, 'utf8'), '', 'blocked projects need no repository reads');
  for (let i = 3; i < 13; i++) f.tasks.push(f.task('ready-' + i, i, 'todo'));
  assert.equal((await read()).ready.length, 10);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').sort(), ['gh', 'git']);
});

test('a warm service uses its GitHub connection instead of spawning the CLI for PR checks', async t => {
  const f = dispatchFixture(t); let reads = 0;
  writeFileSync(join(f.dir, 'gh'), '#!/bin/sh\necho "Unexpected GitHub CLI process on warm dispatch" >&2\nexit 1\n', { mode: 0o755 });
  const clients = { runtime: f.t3, tracker: f.kanvil, github: { pullRequests: async () => { reads++; return []; } } };
  await assert.doesNotReject(async () => { assert.equal((await cycle(f.c, f.store, { manual: true, model: 'sol', ticket: 'FIX-1' }, clients)).reason, 'dispatched'); }, 'a connected service must not invoke the GitHub CLI for fresh PR reads');
  assert.ok(reads > 0); assert.equal(f.launches.length, 1);
});

test('queued fresh repo reads coalesce but a later request cannot reuse a read already started', async t => {
  const f = dispatchFixture(t), { inventory, upNext } = await import('../src/scheduler.ts');
  f.tasks.push(f.task('second-queued', 3, 'todo'), f.task('late-queued', 4, 'todo'));
  f.store.set('upNext', JSON.stringify(upNext(f.c, f.store, await inventory(f.c, f.kanvil, [], [], f.store))));
  const initial = Promise.withResolvers<Awaited<ReturnType<GitHub['pullRequests']>>>(), late = Promise.withResolvers<Awaited<ReturnType<GitHub['pullRequests']>>>(), both = deferred(), later = deferred();
  let reads = 0, second: Promise<any> | undefined, third: Promise<any> | undefined;
  const clients = { runtime: f.t3, tracker: f.kanvil, backgroundInventory: true, github: { pullRequests: async () => { reads++; return reads === 1 ? initial.promise : late.promise; } } };
  const run = (context: ReadContext) => context.run(() => cycle(f.c, f.store, { manual: true, model: 'sol', ticket: '', dryRun: true }, clients));
  const now = Date.now();
  let time = now; t.mock.method(Date, 'now', () => time);
  const first = run(new ReadContext(undefined, stage => {
    if (stage.includes('github.read') && !second) {
      time = now + 100;
      second = run(new ReadContext(undefined, stage => { if (stage.includes('github.read')) both.resolve(); }));
    }
  }));
  try {
    await both.promise; await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1, 'requests queued before capture must share one fresh repository read');
    time = now + 200;
    third = run(new ReadContext(undefined, stage => { if (stage.includes('github.read')) later.resolve(); }));
    await later.promise; await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2, 'a request arriving after capture must start a new read');
    late.resolve([{ title: 'FIX-4 already owned', headRefName: 'fix/FIX-4', body: '' }]);
    assert.equal((await third).reason, 'ticket-order-or-eligibility-changed', 'the late request must observe the newly conflicting PR');
    initial.resolve([]);
    assert.equal((await first).reason, 'would-dispatch'); assert.equal((await second!).reason, 'would-dispatch');
  } finally { initial.resolve([]); late.resolve([]); await Promise.allSettled([first, second, third]); }
});

test('a live T3 ownership change during final reads blocks reservation', async t => {
  const f = dispatchFixture(t); let appeared = false;
  f.hooks.read = async (name, id, final) => { if (final && name === 'ticket' && id === 'root') appeared = true; };
  Object.defineProperty(f.t3, 'peekShell', { configurable: true, value: () => appeared ? {
    threads: [v2Thread({ id: 'external-start', projectId: 'FIX', title: 'Working on FIX-1', status: 'running', activeRunId: 'external-run' })], archivedThreads: [],
    projects: f.c.projects.map(project => ({ id: project.runtimeProjectId, title: project.name, workspaceRoot: project.repoPath })),
  } : undefined });
  assert.equal((await f.run()).reason, 'ticket-order-or-eligibility-changed');
  assert.equal(f.launches.length, 0); assert.equal(f.store.jobs().length, 0);
});

test('losing a live T3 projection forces a current fallback before reservation', async t => {
  const f = dispatchFixture(t); let lost = false;
  const projects = f.c.projects.map(project => ({ id: project.runtimeProjectId, title: project.name, workspaceRoot: project.repoPath }));
  Object.defineProperty(f.t3, 'peekShell', { configurable: true, value: () => lost ? undefined : { threads: [], archivedThreads: [], projects } });
  f.hooks.read = async (name, id, final) => { if (final && name === 'ticket' && id === 'root') lost = true; };
  const shell = f.t3.shell.bind(f.t3);
  t.mock.method(f.t3, 'shell', async (...args: Parameters<typeof shell>) => {
    const lostWhenRead = lost;
    const value = await shell(...args);
    return lostWhenRead ? { ...value, threads: [v2Thread({ id: 'fallback-owner', projectId: 'FIX', title: 'Working on FIX-1', status: 'running', activeRunId: 'external-run' })] } : value;
  });
  assert.equal((await f.run()).reason, 'ticket-order-or-eligibility-changed');
  assert.equal(f.launches.length, 0); assert.equal(f.store.jobs().length, 0);
});

test('final ancestry checks do not enumerate the selected ticket siblings', async t => {
  const f = dispatchFixture(t); f.tasks.push(f.task('parent', 3));
  f.relations.push({ sourceTaskId: 'parent', targetTaskId: 'root', relationType: 'subtask' });
  const relations = f.kanvil.relations.bind(f.kanvil); let checked = false;
  t.mock.method(f.kanvil, 'relations', async (...args: Parameters<typeof relations>) => {
    const [id, fresh, children] = args;
    if (id === 'parent' && fresh) { checked = true; assert.equal(children, false, 'ancestor blocker checks must not paginate unrelated children'); }
    return relations(...args);
  });
  assert.equal((await f.run()).reason, 'dispatched'); assert.equal(checked, true);
});

test('trusted live quota avoids a foreground provider probe within configured freshness', async t => {
  const f = dispatchFixture(t), quote = f.provider();
  quote.usageLimits.checkedAt = new Date(Date.now() - 5000).toISOString();
  t.mock.method(f.t3, 'peekProvider', () => quote);
  t.mock.method(f.t3, 'provider', async () => { assert.fail('a current connected allowance must not force provider discovery'); });
  const { readModelQuota } = await import('../src/models.ts');
  const quota = await readModelQuota(f.t3, f.c, {}, 'sol', true, true);
  assert.equal(quota.hasAllowance, true);
});

test('a live allowance exhaustion arriving during checks prevents the reservation', async t => {
  const f = dispatchFixture(t), quote = f.provider();
  t.mock.method(f.t3, 'peekProvider', () => structuredClone(quote));
  f.hooks.read = async (name, id, final) => { if (final && name === 'ticket' && id === 'root') quote.usageLimits.windows[0].usedPercent = 100; };
  const result = await f.run();
  assert.equal(result.reason, 'codex-quota-exhausted');
  assert.equal(f.launches.length, 0); assert.equal(f.store.jobs().length, 0);
});

test('prepared selection rechecks selected-repository branches and moves to the next hint', async t => {
  const f = dispatchFixture(t), { inventory, upNext } = await import('../src/scheduler.ts');
  f.tasks.push(f.task('second-hint', 3, 'todo'));
  const queue = await inventory(f.c, f.kanvil, [], [], f.store); f.store.set('upNext', JSON.stringify(upNext(f.c, f.store, queue)));
  const repo = f.c.projects[0].repoPath;
  execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', 'fixture']);
  execFileSync('git', ['-C', repo, 'branch', 'fix/FIX-1-existing']);
  t.mock.method(f.kanvil, 'tasks', async () => { assert.fail('stale hints must not trigger a queue-wide scan'); });
  const result = await cycle(f.c, f.store, { manual: true, model: 'sol', ticket: '' }, { runtime: f.t3, tracker: f.kanvil, backgroundInventory: true });
  assert.equal(result.reason, 'dispatched'); assert.equal(result.ticket, 'FIX-3', 'a newly conflicting branch must prevent the old hint from launching');
  assert.equal(f.launches.length, 1);
});

test('parallel warm requests prepare distinct hints without repeating the selected read', async t => {
  const f = serviceFixture(t), { inventory, upNext } = await import('../src/scheduler.ts'), first = deferred(), release = deferred(), second = deferred();
  f.c.concurrency.codex = 2; writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  f.tasks.push(f.task('parallel-hint', 3, 'todo'));
  const queue = await inventory(f.c, f.kanvil, [], [], f.store); f.store.set('upNext', JSON.stringify(upNext(f.c, f.store, queue))); f.calls.length = 0;
  const quote = f.provider(); quote.usageLimits.checkedAt = new Date(Date.now() - 5000).toISOString();
  t.mock.method(f.t3, 'peekProvider', () => structuredClone(quote));
  t.mock.method(f.t3, 'launch', async (command: any) => { f.launches.push(command); if (command.title === 'Factory: FIX-1') { first.resolve(); await release.promise; } else second.resolve(); });
  const runs = [1, 2].map(() => f.internal.handle({ type: 'dispatch', options: { ticket: '', model: 'sol' } }));
  try {
    await first.promise;
    assert.equal(await Promise.race([second.promise.then(() => true), delay(1500, false, { ref: false })]), true);
    assert.equal(f.calls.filter(call => call.startsWith('ticket:root:')).length, 1, 'another request must pick a distinct preparation hint before remote checks');
  } finally { release.resolve(); await Promise.allSettled(runs); }
  assert.equal(f.launches.length, 2);
});

test('parallel unnamed starts choose other eligible labels instead of colliding on the last app slot', async t => {
  const f = serviceFixture(t), { inventory, upNext } = await import('../src/scheduler.ts');
  f.c.concurrency.codex = 2;
  f.c.projects[0].labelLimits = { app: 1 }; writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  f.tasks[0].labels!.push({ name: 'app' });
  const app = f.task('another-app', 3, 'todo'); app.labels!.push({ name: 'app' }); f.tasks.push(app, f.task('web-work', 4, 'todo'));
  f.store.set('upNext', JSON.stringify(upNext(f.c, f.store, await inventory(f.c, f.kanvil, [], [], f.store))));
  const quote = f.provider(); t.mock.method(f.t3, 'peekProvider', () => structuredClone(quote));
  const results = await Promise.all([0, 1].map(() => f.internal.handle({ type: 'dispatch', options: { ticket: '', model: 'sol', overrideLimits: ['idle', 'reserve'] } })));
  assert.equal(results.filter(result => result.data.reason === 'dispatched').length, 2, 'both starts must find eligible work while respecting app capacity');
  const jobs = f.store.jobs();
  assert.equal(jobs.filter(job => job.labels?.includes('app')).length, 1); assert.ok(jobs.some(job => job.ticketKey === 'FIX-4'));
});

test('a failed preparation releases its temporary label occupancy', async t => {
  const f = serviceFixture(t);
  f.c.projects[0].labelLimits = { app: 1 }; f.tasks[0].labels!.push({ name: 'app' }); writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  const prepare = f.t3.prepareLaunch.bind(f.t3); let first = true;
  t.mock.method(f.t3, 'prepareLaunch', async () => { if (first) { first = false; throw new Error('Fixture connection failed'); } return prepare(); });
  const failed = await f.internal.handle({ type: 'dispatch', options: { ticket: '', model: 'sol' } });
  assert.equal(failed.data.notLaunched, true); assert.equal(f.store.jobs().length, 0);
  const retried = await f.internal.handle({ type: 'dispatch', options: { ticket: '', model: 'sol' } });
  assert.equal(retried.data.reason, 'dispatched'); assert.equal(retried.data.ticket, 'FIX-1');
});

test('an unnamed start skips a hint whose fresh labels hit an occupied slot', async t => {
  const f = dispatchFixture(t), { inventory, upNext } = await import('../src/scheduler.ts');
  f.c.concurrency.codex = 2;
  f.c.projects[0].labelLimits = { app: 1 }; writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  const app = f.task('occupied-app', 3, 'todo'); app.labels!.push({ name: 'app' }); f.tasks.push(app, f.task('other-web', 4, 'todo'));
  assert.equal((await cycle(f.c, f.store, { manual: true, model: 'sol', ticket: 'FIX-3' }, { runtime: f.t3, tracker: f.kanvil })).reason, 'dispatched');
  f.store.set('upNext', JSON.stringify(upNext(f.c, f.store, await inventory(f.c, f.kanvil, [], f.store.jobs(), f.store))));
  f.tasks[0].labels!.push({ name: 'app' }); // The prepared hint predates this native metadata change.
  const result = await cycle(f.c, f.store, { manual: true, model: 'sol', ticket: '' }, { runtime: f.t3, tracker: f.kanvil, backgroundInventory: true });
  assert.equal(result.reason, 'dispatched'); assert.equal(result.ticket, 'FIX-4');
  assert.equal(f.store.jobs().filter(job => job.labels?.includes('app')).length, 1);
});

test('quota recovery runs one bounded backoff per provider, ends on a fresh reading and wakes admission', async t => {
  const f = serviceFixture(t);
  f.c.models.push({ ...f.c.models[0], id: 'opus', name: 'Opus', automatic: false, model: { ...f.c.models[0].model, instanceId: 'claudeAgent', model: 'fixture-claude' } });
  writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  const failing = new Set(['codex', 'claudeAgent']), probes: string[] = [], admissions: string[] = [];
  let gate: Promise<void> | undefined;
  t.mock.method(f.t3, 'provider', async (id: string, refresh: boolean) => {
    if (refresh) probes.push(id);
    await gate;
    const p = f.provider(id); if (failing.has(id)) p.usageLimits.checkedAt = new Date(0).toISOString();
    return p;
  });
  t.mock.method(f.internal, 'scheduleAdmissions', (reason: string, kind: string) => { admissions.push(`${reason}:${kind}`); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.internal.watchQuota?.(f.t3);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await f.internal.idle; };
  const rounds = (id: string) => probes.filter(probe => probe === id).length / 2; // each bounded read makes two forced attempts

  // A per-stream failure caught by refreshQuota reaches the owner; the event storm joins its lifecycle.
  assert.equal(await refreshQuota(f.c, f.store, f.t3, () => f.c, 'codex'), false);
  assert.equal(rounds('codex'), 1);
  for (let n = 0; n < 50; n++) f.t3.onQuota!('codex', false);
  for (const seconds of [1, 2, 5, 10, 30, 30]) {
    const seen = rounds('codex');
    await step(seconds * 1000 - 1); assert.equal(rounds('codex'), seen, `no retry before ${seconds}s`);
    await step(1); assert.equal(rounds('codex'), seen + 1, `one retry after ${seconds}s`);
    f.t3.onQuota!('codex', false);
  }

  // A slow probe is never overlapped by timers or failure reports.
  const release = deferred(); gate = release.promise; f.beforeClose.unshift(() => release.resolve());
  await step(29_999); t.mock.timers.tick(1);
  for (let n = 0; n < 10; n++) { await new Promise(resolve => setImmediate(resolve)); f.t3.onQuota!('codex', false); t.mock.timers.tick(30_000); }
  assert.equal(probes.filter(id => id === 'codex').length % 2, 1, 'the single in-flight retry is still waiting');
  gate = undefined; release.resolve(); await f.internal.idle;
  const capped = rounds('codex');
  assert.equal(Number.isInteger(capped), true);

  // Another provider recovers independently while the first is still backing off.
  await readModelQuota(f.t3, f.c, {}, 'opus').catch(() => {});
  assert.equal(rounds('claudeAgent'), 1);
  await step(1000); assert.equal(rounds('claudeAgent'), 2, 'the first retry is within 2 seconds');
  failing.delete('claudeAgent');
  await step(2000);
  assert.deepEqual(admissions, ['quota-recovered:tickets', 'quota-recovered:chains', 'quota-recovered:upstream'], 'recovery wakes admission through the normal lanes');
  const recovered = probes.filter(id => id === 'claudeAgent').length;
  assert.equal(rounds('codex'), capped, 'the other provider did not wait on this one');
  await step(26_999); assert.equal(rounds('codex'), capped);
  await step(1); assert.equal(rounds('codex'), capped + 1);
  failing.delete('codex'); await step(30_000);
  assert.equal(admissions.length, 6);
  const settled = probes.length;
  await step(120_000);
  assert.equal(probes.length, settled, 'fresh readings return both providers to the ordinary cadence');
  assert.equal(probes.filter(id => id === 'claudeAgent').length, recovered);

  // A new failure starts again from the first delay.
  failing.add('codex'); f.t3.onQuota!('codex', false);
  await step(1000); assert.equal(probes.length, settled + 2, 'backoff resets after recovery');
  assert.equal(f.launches.length, 0, 'recovery never submits work directly');

  // Replacing the T3 connection disposes the old lifecycle and ignores its client.
  t.mock.method(T3.prototype, 'subscribe', async () => {});
  const old = f.t3; f.internal.connectRuntime(f.c);
  assert.equal(f.internal.quotaRecovery.size, 0);
  old.onQuota!('codex', false); assert.equal(f.internal.quotaRecovery.size, 0, 'a retired client cannot start recovery');
  await step(60_000); assert.equal(probes.length, settled + 2);
  f.internal.runtime.onQuota('codex', false); assert.equal(f.internal.quotaRecovery.size, 1);
  await f.service.stop();
  assert.equal(f.internal.quotaRecovery.size, 0, 'shutdown disposes recovery timers');
});

test('two simultaneous Epic starts make one plan', async t => {
  const f = dispatchFixture(t), gate = deferred();
  f.relations.splice(0);
  f.tasks.splice(0, f.tasks.length, f.task('a', 1, 'todo'), f.task('b', 2, 'todo'));
  f.epics.push({ id: 'epic', title: 'Launch', archived: false, members: ['a', 'b'], restrictedCount: 0 });
  f.c.concurrency.codex = 2; writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  let arrivals = 0;
  f.hooks.epics = async () => { if (++arrivals === 2) gate.resolve(); await gate.promise; };
  const start = () => cycle(f.c, f.store, { manual: true, epic: 'epic', model: 'auto', overrideLimits: ['idle', 'reserve', 'labels'] } as any, { runtime: f.t3, tracker: f.kanvil });
  const results = await Promise.all([start(), start()]);
  assert.deepEqual(results.map(result => result.reason).toSorted(), ['epic-already-running', 'plan-started']);
  assert.equal(f.store.plans().length, 1);
  assert.equal(f.launches.length, 2);
});

test('an Epic started during an automatic pass final validation takes the ticket that pass selected', async t => {
  const f = dispatchFixture(t);
  f.relations.splice(0);
  f.tasks.splice(0, f.tasks.length, f.task('a', 1, 'todo'));
  let started = false;
  f.hooks.quota = async refresh => {
    if (!refresh || started) return;
    started = true;
    f.store.savePlan({ id: 'running', createdAt: new Date().toISOString(), epic: { id: 'epic', title: 'Launch' }, tickets: [{ id: 'a', key: 'FIX-1', title: 'Fixture', projectId: 'FIX', status: 'todo', priority: 'high', createdAt: '2026-01-01', runnable: true, blockedBy: [], done: false }], model: 'sol', overrideLimits: [], state: 'active' });
  };
  const result = await cycle(f.c, f.store, {}, { runtime: f.t3, tracker: f.kanvil, workKind: 'tickets' });
  assert.equal(started, true);
  assert.equal(f.launches.length, 0, JSON.stringify(result));
});

test('the service accepts a limit-blocked request and its admission lane resumes it while automation is paused', async t => {
  const f = serviceFixture(t);
  f.c.enabled = false; f.c.projects[0].labelLimits = { med: 0 };
  writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  const result = await f.internal.handle({ type: 'dispatch', options: { requestId: '85361558-2392-4b82-a7eb-73d8f1154c45', ticket: 'FIX-1', model: 'sol', overrideLimits: [] } });
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.data.reason, 'plan-started');
  assert.equal(f.launches.length, 0);
  f.internal.scheduleAdmissions('timer', 'chains'); await f.internal.idle;
  assert.equal(f.launches.length, 0);
  f.c.projects[0].labelLimits = {};
  writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  f.internal.scheduleAdmissions('config', 'chains'); await f.internal.idle;
  assert.equal(f.launches.length, 1);
  assert.equal(f.store.plan(result.data.planId)?.state, 'done');
});
