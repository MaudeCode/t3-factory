import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pruneActivityMarkers } from '../src/scheduler.ts';
import { Store } from '../src/store.ts';
import { ReadContext } from '../src/read-context.ts';
import { T3 } from '../src/t3/clients.ts';
import { Kanvil } from '../src/kanvil.ts';
import { executing, providerExecuting } from '../src/t3/run.ts';
import { publicStopCommand, v2Shell, v2Thread } from './v2-fixture.ts';
import { fixtureSocket } from './rpc-fixture.ts';

function fixtureT3(t: test.TestContext, routes: Record<string, (init?: RequestInit) => Response>, persistent = false) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-protocol-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const credentialFile = join(dir, 'credential.json');
  writeFileSync(credentialFile, JSON.stringify({ token: 'fixture-token' }));
  const requests: { path: string; headers: Headers }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init?: RequestInit) => {
    const url = new URL(input);
    requests.push({ path: url.pathname, headers: new Headers(init?.headers) });
    const route = routes[url.pathname];
    return route ? route(init) : new Response('not found', { status: 404 });
  });
  return { t3: new T3({ url: 'http://t3.invalid', credentialFile }, { persistent }), requests };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('desktop thread links resolve the configured environment and preserve opaque thread IDs', async t => {
  const f = fixtureT3(t, { '/.well-known/t3/environment': () => json({ environmentId: 'environment-1', orchestrationProtocolVersion: 2 }) });
  assert.equal(await f.t3.threadLink('mcp:thread/with %'), 't3code://threads/environment-1/mcp%3Athread%2Fwith%20%25');
  assert.equal(f.requests[0].headers.has('authorization'), false, 'the public descriptor needs no scheduler credential');
});

test('desktop thread links fail explicitly when environment resolution is unavailable', async t => {
  for (const [name, response] of [['missing ID', json({})], ['empty ID', json({ environmentId: '' })], ['unavailable', json({}, 503)]] as const) await t.test(name, async t => {
    const f = fixtureT3(t, { '/.well-known/t3/environment': () => response });
    await assert.rejects(f.t3.threadLink('thread'), /environment|Too small/);
  });
});

test('every T3 request negotiates orchestration protocol v2 and reads the v2 shell', async t => {
  const { t3, requests } = fixtureT3(t, {
    '/api/orchestration/shell': init => new Headers(init?.headers).get('x-t3-orchestration-protocol') === '2' ? json(v2Shell()) : json({ _tag: 'HttpApiSchemaError' }, 400),
    '/api/auth/websocket-ticket': () => json({ ticket: 'fixture-ticket' }),
  });
  const shell = await t3.shell();
  assert.equal(shell.threads[0].status, 'completed');
  assert.equal(shell.projects[0].workspaceRoot, '/tmp/fixture-repo');
  const socket = new URL(await t3.socketUrl());
  assert.equal(socket.searchParams.get('orchestrationProtocol'), '2');
  assert.equal(socket.protocol, 'ws:');
  assert.ok(requests.length >= 2 && requests.every(r => r.headers.get('x-t3-orchestration-protocol') === '2'));
});

test('a truncated T3 GET response is recovered once without repeating writes', async t => {
  const failure = new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  let reads = 0;
  const f = fixtureT3(t, { '/api/orchestration/shell': () => ++reads === 1 ? Object.assign(json({}), { json: async () => { throw failure; } }) : json(v2Shell([])) });
  const shell = await f.t3.shell();
  assert.deepEqual(shell.threads, []);
  assert.equal(reads, 2, 'one truncated read must recover using a new GET');
});

test('repeated truncated T3 GET responses stop after one retry and retain the cause', async t => {
  const failure = new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  let reads = 0;
  const f = fixtureT3(t, { '/api/orchestration/shell': () => { reads++; return Object.assign(json({}), { json: async () => { throw failure; } }); } });
  await assert.rejects(f.t3.shell(), error => error === failure);
  assert.equal(reads, 2, 'a persistent failure must not create an unbounded retry loop');
});

test('a truncated T3 POST response is never replayed', async t => {
  const failure = new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  const f = fixtureT3(t, { '/api/auth/websocket-ticket': () => Object.assign(json({}), { json: async () => { throw failure; } }) });
  await assert.rejects(f.t3.socketUrl(), error => error === failure);
  assert.equal(f.requests.length, 1);
});

test('a rejected protocol header reports the mismatch instead of a bare HTTP 400', async t => {
  for (const [descriptor, required] of [[{ serverVersion: '0.0.1' }, 'v1'], [{ serverVersion: '9.0.0', orchestrationProtocolVersion: 3 }, 'v3']] as const) {
    const { t3 } = fixtureT3(t, {
      '/api/orchestration/shell': () => json({ _tag: 'HttpApiSchemaError' }, 400),
      '/.well-known/t3/environment': () => json({ environmentId: 'env', label: 'Fixture', ...descriptor }),
    });
    await assert.rejects(t3.shell(), new RegExp(`T3 orchestration protocol mismatch \\(scheduler speaks v2, server requires ${required}\\)`));
  }
  for (const descriptor of [() => json({ environmentId: 'env', label: 'Fixture', orchestrationProtocolVersion: 2 }), () => json({ error: 'unavailable' }, 503)]) {
    const { t3 } = fixtureT3(t, { '/api/orchestration/shell': () => json({ _tag: 'HttpApiSchemaError' }, 400), '/.well-known/t3/environment': descriptor });
    await assert.rejects(t3.shell(), /^Error: T3 \/api\/orchestration\/shell returned HTTP 400$/, 'a matching or unknown protocol keeps the plain status');
  }
});

test('thread detail reads user messages and answered runtime requests from the bounded v2 projection', async t => {
  const { t3, requests } = fixtureT3(t, {
    '/api/orchestration/threads/thread-1/bounded': () => json({ snapshotSequence: 1, historyCursor: null, hasMoreHistory: false, latestLocalTurnOrdinal: 1, projection: {
      thread: v2Thread(), updatedAt: '2026-01-01T00:00:00.000Z',
      messages: [{ id: 'm1', threadId: 'thread-1', runId: null, nodeId: null, role: 'user', text: 'hi', attachments: [], streaming: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
      runtimeRequests: [
        { id: 'r1', kind: 'user_input', status: 'resolved', createdAt: '2026-01-01T00:01:00.000Z', resolvedAt: '2026-01-01T00:02:00.000Z' },
        { id: 'r2', kind: 'permission', status: 'resolved', createdAt: '2026-01-01T00:03:00.000Z', resolvedAt: '2026-01-01T00:04:00.000Z' },
        { id: 'r3', kind: 'dynamic_tool_call', status: 'resolved', createdAt: '2026-01-01T00:05:00.000Z', resolvedAt: '2026-01-01T00:06:00.000Z' },
        { id: 'r4', kind: 'command', status: 'pending', createdAt: '2026-01-01T00:07:00.000Z', resolvedAt: null },
      ],
    } }),
  });
  const detail = await t3.detail('thread-1');
  assert.equal(requests[0].path, '/api/orchestration/threads/thread-1/bounded');
  assert.deepEqual(detail.messages.map(m => m.id), ['m1']);
  assert.deepEqual(detail.responses.map(r => r.createdAt), ['2026-01-01T00:02:00.000Z', '2026-01-01T00:04:00.000Z'], 'only human answers count, not tool calls or pending requests');
});

test('the shell marks a run orphaned once every provider session stopped, and fails closed', async t => {
  const old = new Date(Date.now() - 3_600_000).toISOString(), fresh = new Date().toISOString();
  const active = (id: string, updatedAt = old) => v2Thread({ id, status: 'queued', activeRunId: 'run-1', updatedAt });
  const projection = (sessions: string[], runs = [{ id: 'run-1', status: 'running' }, { id: 'run-2', status: 'queued' }]) =>
    () => json({ projection: { runs: runs.map(r => ({ ...r, completedAt: null })), providerSessions: sessions.map(status => ({ status, updatedAt: old })) } });
  const { t3, requests } = fixtureT3(t, {
    '/api/orchestration/shell': () => json(v2Shell([
      active('stopped'), active('error'), active('mixed'), active('none'), active('missing-run'), active('failure'), active('invalid'), active('fresh', fresh),
      v2Thread({ id: 'waiting', status: 'waiting', activeRunId: 'run-1', updatedAt: old, pendingRuntimeRequest: { kind: 'user_input', createdAt: old } }),
      v2Thread({ id: 'requested', status: 'running', activeRunId: 'run-1', updatedAt: old, pendingRuntimeRequest: { kind: 'user_input', createdAt: old } }),
    ])),
    '/api/orchestration/threads/stopped/bounded': projection(['stopped']),
    '/api/orchestration/threads/error/bounded': projection(['error', 'stopped']),
    '/api/orchestration/threads/mixed/bounded': projection(['stopped', 'ready']),
    '/api/orchestration/threads/none/bounded': projection([]),
    '/api/orchestration/threads/missing-run/bounded': projection(['stopped'], [{ id: 'run-0', status: 'running' }]),
    '/api/orchestration/threads/failure/bounded': () => json({ error: 'unavailable' }, 500),
    '/api/orchestration/threads/invalid/bounded': () => new Response('not json', { status: 200 }),
  });
  const orphaned = (shell: Awaited<ReturnType<T3['shell']>>) => shell.threads.filter(x => x.orphanedRun).map(x => x.id);
  assert.deepEqual(orphaned(await t3.shell()), ['stopped', 'error']);
  const bounded = () => requests.filter(r => r.path.endsWith('/bounded')).map(r => r.path.split('/')[4]);
  assert.deepEqual(bounded(), ['stopped', 'error', 'mixed', 'none', 'missing-run', 'failure', 'invalid'], 'fresh, waiting and requested threads make no bounded request');
  assert.deepEqual(orphaned(await t3.shell()), ['stopped', 'error']);
  assert.deepEqual(bounded().slice(7), ['failure', 'invalid'], 'verdicts are cached per thread update; failed reads retry');
});

test('old internal requests undergo orphan probing without exposing human requests or releasing live work', async t => {
  const old = new Date(Date.now() - 3_600_000).toISOString(), fresh = new Date().toISOString();
  for (const kind of ['dynamic_tool_call', 'auth_refresh']) {
    const thread = (id: string, status = 'running', updatedAt = old, requestKind = kind) => v2Thread({ id, status, activeRunId: 'run-1', updatedAt, pendingRuntimeRequest: { kind: requestKind, createdAt: updatedAt } });
    const projection = (status: string, sessions: string[]) => () => json({ projection: { runs: [{ id: 'run-1', status }], providerSessions: sessions.map(status => ({ status })) } });
    const { t3, requests } = fixtureT3(t, {
      '/api/orchestration/shell': () => json(v2Shell([thread('stopped'), thread('waiting', 'waiting'), { ...thread('handoff', 'waiting'), pendingRuntimeRequest: null }, thread('live'), thread('failed-read'), thread('fresh', 'running', fresh), thread('human', 'waiting', old, 'user_input'), thread('unknown', 'running', old, 'future_request')])),
      '/api/orchestration/threads/stopped/bounded': projection('running', ['stopped', 'error']),
      '/api/orchestration/threads/waiting/bounded': projection('waiting', ['stopped']),
      '/api/orchestration/threads/handoff/bounded': projection('waiting', ['stopped']),
      '/api/orchestration/threads/live/bounded': projection('running', ['stopped', 'ready']),
      '/api/orchestration/threads/failed-read/bounded': () => json({ error: 'unavailable' }, 500),
    });
    const shell = await t3.shell();
    assert.deepEqual(shell.threads.filter(t => t.orphanedRun).map(t => t.id), ['stopped', 'waiting', 'handoff'], kind);
    for (const id of ['stopped', 'waiting', 'handoff']) {
      const orphan = shell.threads.find(t => t.id === id)!;
      assert.equal(executing(orphan), false, 'a stopped internal handoff releases execution');
      assert.equal(providerExecuting(orphan, new Map()), false);
    }
    for (const id of ['live', 'failed-read', 'fresh']) assert.equal(executing(shell.threads.find(t => t.id === id)!), true, id);
    assert.deepEqual(requests.filter(r => r.path.endsWith('/bounded')).map(r => r.path.split('/')[4]), ['stopped', 'waiting', 'handoff', 'live', 'failed-read'], 'human and fresh requests are not probed');
  }
});

function fixtureRpc(t: test.TestContext, reply: (request: { id: string; tag: string; payload: unknown }) => unknown[], persistent = false) {
  const socket = fixtureSocket(t, reply);
  const { t3 } = fixtureT3(t, {}, persistent);
  t.after(async () => { await (t3 as any).close?.(); });
  t.mock.method(t3, 'socketUrl', async () => 'ws://fixture');
  return { t3, ...socket };
}
const success = (request: { id: string }) => ({ _tag: 'Exit', requestId: request.id, exit: { _tag: 'Success', value: null } });

for (const kind of ['shell', 'providers'] as const) test(`slow ${kind} fallback reads remain shared until settlement`, async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const requestIds: string[] = [];
  let reads = 0, held = true, now = Date.now();
  const f = fixtureRpc(t, request => {
    if (request.tag !== 'server.getConfig') return [success(request)];
    reads++; entered.resolve();
    if (held) { requestIds.push(request.id); return []; }
    return [{ ...success(request), exit: { _tag: 'Success', value: { providers: [] } } }];
  }, true);
  if (kind === 'shell') t.mock.method(f.t3, 'request', async () => {
    reads++; entered.resolve(); await release.promise; return v2Shell();
  });
  t.mock.method(Date, 'now', () => now);
  const read = () => kind === 'shell' ? f.t3.shell() : f.t3.providers();
  const pending = [read()];
  const finish = () => { held = false; release.resolve(); for (const id of requestIds.splice(0)) f.respond(id, { providers: [] }); };
  try {
    await entered.promise;
    now += 1001;
    pending.push(read());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1, 'cache age cannot replace an unfinished request');
    finish(); await Promise.all(pending);
    await read();
    assert.equal(reads, 2, 'a settled result still expires at the original cache deadline');
  } finally { finish(); await Promise.allSettled(pending); }
});

test('persistent RPC multiplexes independent calls over one connection', async t => {
  const f = fixtureRpc(t, request => [success(request)], true);
  await Promise.all([1, 2, 3].map(id => f.t3.dispatch({ id })));
  assert.equal(f.connections(), 1, 'a connected client must reuse its transport across concurrent RPCs');
});

test('persistent RPC reconnects for the next caller without replaying a submitted mutation', async t => {
  const f = fixtureRpc(t, request => [success(request)], true);
  await f.t3.dispatch({ id: 'first' });
  f.disconnect();
  await f.t3.dispatch({ id: 'second' });
  assert.equal(f.connections(), 2);
  assert.deepEqual(f.requests().filter(request => request.tag === 'orchestration.dispatchCommand').map(request => request.payload), [{ id: 'first' }, { id: 'second' }]);
});

test('connected shell snapshots and updates serve warm reads without HTTP scans', async t => {
  const shell = { ...v2Shell([v2Thread({ id: 'live', title: 'Before' })]), archivedThreads: [v2Thread({ id: 'old' })] };
  const dir = mkdtempSync(join(tmpdir(), 'factory-inventory-')), store = new Store(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.set('seenOwned:old', 'before');
  let shellRequest = '';
  const f = fixtureRpc(t, request => {
    if (request.tag === 'orchestration.subscribeShell') { shellRequest = request.id; return [{ _tag: 'Chunk', requestId: request.id, values: [{ kind: 'snapshot', snapshot: shell }] }]; }
    if (request.tag === 'subscribeServerConfig') return [{ _tag: 'Chunk', requestId: request.id, values: [{ version: 1, type: 'snapshot', config: { providers: [] } }] }];
    return [success(request)];
  }, true);
  t.mock.method(f.t3, 'request', async () => { assert.fail('a synchronized shell stream must not re-fetch the whole HTTP shell'); });
  const seen = Promise.withResolvers<void>(), controller = new AbortController();
  const stream = f.t3.subscribe((item: any) => { if (item?.kind === 'snapshot') seen.resolve(); }, controller.signal);
  try {
    await seen.promise;
    assert.equal((await f.t3.shell(false, true)).threads[0].title, 'Before');
    await pruneActivityMarkers(f.t3, store);
    assert.equal(store.get('seenOwned:old'), 'before');
    const archive = (await f.t3.shell()).archivedThreads;
    const previous = await f.t3.inventorySnapshot();
    assert.equal((await f.t3.inventorySnapshot()).runs, previous.runs);
    f.respond(shellRequest, { kind: 'thread.updated', sequence: shell.snapshotSequence + 1, location: 'active', thread: v2Thread({ id: 'live', title: 'After' }) }, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.t3.shell(false, true)).threads[0].title, 'After');
    assert.equal((await f.t3.shell()).archivedThreads, archive, 'active updates must preserve the archive array');
    f.respond(shellRequest, { kind: 'thread.updated', sequence: shell.snapshotSequence + 1, location: 'active', thread: v2Thread({ id: 'same-sequence' }) }, true);
    f.respond(shellRequest, { kind: 'snapshot', snapshot: shell }, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.t3.shell()).threads.length, 2, 'same-sequence entity changes apply and older snapshots cannot replace them');
    f.respond(shellRequest, { kind: 'thread.removed', sequence: shell.snapshotSequence + 2, location: 'active', threadId: 'live' }, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual((await f.t3.shell()).threads.map(thread => thread.id), ['same-sequence']);
    assert.deepEqual((await f.t3.inventorySnapshot()).runs.map(t => t.id), ['same-sequence', 'old']);
    assert.deepEqual(previous.runs.map(t => t.id), ['live', 'old']);
    assert.equal((await f.t3.shell()).archivedThreads, archive, 'active removals preserve the archive');
    const active = (await f.t3.shell()).threads;
    f.respond(shellRequest, { kind: 'thread.updated', sequence: 44, location: 'archive', thread: v2Thread({ id: 'old', title: 'Archived' }) }, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.t3.shell()).threads, active);
    f.respond(shellRequest, { kind: 'thread.updated', sequence: 44, location: 'active', thread: v2Thread({ id: 'old' }) }, true);
    await new Promise(resolve => setImmediate(resolve));
    const moved = await f.t3.shell();
    assert.equal(moved.archivedThreads.length, 0);
    assert.deepEqual(moved.threads.map(t => t.id), ['same-sequence', 'old']);
    assert.equal(archive.length, 1);
    assert.equal(f.connections(), 1, 'streams and requests share the owning RPC connection');
    const fallback = t.mock.method(f.t3, 'request', async () => v2Shell([v2Thread({ id: 'direct' })]));
    await f.t3.snapshot(true, true);
    assert.equal(fallback.mock.callCount(), 1, 'owner checks still read the server');
    f.respond(shellRequest, { kind: 'thread.removed', sequence: shell.snapshotSequence + 4, threadId: 'old' }, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.t3.inventorySnapshot()).runs[0].id, 'direct', 'a sequence gap loses archive trust');
    const { archivedThreads, ...partial } = shell;
    f.respond(shellRequest, { kind: 'snapshot', snapshot: { ...partial, snapshotSequence: shell.snapshotSequence + 5 } }, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.t3.inventorySnapshot()).runs[0].id, 'direct', 'an omitted archive cannot restore trust');
    assert.equal(fallback.mock.callCount(), 3);
  } finally { controller.abort(); await stream; }
});

test('overlapping warm readers do not copy the whole shell or mutate another reader snapshot', async t => {
  const ready = Promise.withResolvers<void>(); let requestId = '';
  const f = fixtureRpc(t, request => {
    if (request.tag === 'orchestration.subscribeShell') { requestId = request.id; return [{ _tag: 'Chunk', requestId: request.id, values: [{ kind: 'snapshot', snapshot: v2Shell([v2Thread({ id: 'shared', title: 'Before', latestVisibleMessage: { text: 'x'.repeat(100000) } })]) }] }]; }
    if (request.tag === 'subscribeServerConfig') return [{ _tag: 'Chunk', requestId: request.id, values: [{ type: 'snapshot', config: { providers: [] } }] }];
    return [success(request)];
  }, true);
  const controller = new AbortController(), stream = f.t3.subscribe((item: any) => { if (item.kind === 'snapshot') ready.resolve(); }, controller.signal);
  try {
    await ready.promise;
    const clone = globalThis.structuredClone;
    t.mock.method(globalThis, 'structuredClone', (value: unknown) => { assert.ok(!value || typeof value !== 'object' || !('threads' in value), 'warm reads cannot deep-copy the global shell on the shared event loop'); return clone(value); });
    const snapshots = await Promise.all(Array.from({ length: 20 }, () => f.t3.shell(false, true)));
    assert.throws(() => { snapshots[0].threads[0].modelSelection.model = 'cannot-change-another-reader'; }, TypeError);
    f.respond(requestId, { kind: 'thread.updated', sequence: 43, location: 'active', thread: v2Thread({ id: 'shared', title: 'After' }) }, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(snapshots.every(shell => shell.threads[0].title === 'Before'), 'an update cannot mutate a snapshot already being validated');
    assert.equal((await f.t3.shell()).threads[0].title, 'After');
  } finally { controller.abort(); await stream; }
});

// What changes the admission revision is owned by test/quiet-pass.test.ts, through the service lane that reads it.
test('the admission revision is unknown without both live views and differs after a reconnect', async t => {
  const ready = Promise.withResolvers<void>(), reconnected = { shell: Promise.withResolvers<void>(), providers: Promise.withResolvers<void>() };
  // Each connection serves different content, so a revision repeated across connections would hide a change.
  const provider = () => ({ instanceId: 'codex', driver: 'codex', status: f.connections() > 1 ? 'error' : 'ready', installed: true, enabled: true, models: [] });
  const f = fixtureRpc(t, request => {
    if (request.tag === 'orchestration.subscribeShell') return [{ _tag: 'Chunk', requestId: request.id, values: [{ kind: 'snapshot', snapshot: v2Shell([v2Thread({ id: 'live', title: `Connection ${f.connections()}` })]) }] }];
    if (request.tag === 'subscribeServerConfig') return [{ _tag: 'Chunk', requestId: request.id, values: [{ type: 'snapshot', config: { providers: [provider()] } }] }];
    return [success(request)];
  }, true);
  assert.equal(f.t3.admissionRevision(), undefined, 'no live view reports no changes');
  const controller = new AbortController(), stream = f.t3.subscribe((item: any) => {
    if (item.kind === 'providers.updated') { ready.resolve(); if (f.connections() > 1) reconnected.providers.resolve(); }
    if (item.kind === 'snapshot' && f.connections() > 1) reconnected.shell.resolve();
  }, controller.signal);
  try {
    await ready.promise;
    const revision = f.t3.admissionRevision();
    assert.notEqual(revision, undefined);
    f.disconnect(false);
    assert.equal(f.t3.admissionRevision(), undefined, 'a disconnected view cannot vouch for unchanged inputs');
    // The streams retry after their backoff; a controlled clock elapses it.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    f.disconnect();
    let done = false; void Promise.all([reconnected.shell.promise, reconnected.providers.promise]).then(() => { done = true; });
    for (let backoff = 0; !done && backoff < 10; backoff++) { t.mock.timers.tick(1000); await new Promise(resolve => setImmediate(resolve)); }
    assert.ok(done, 'both streams reconnect');
    assert.notEqual(f.t3.admissionRevision(), undefined);
    assert.notEqual(f.t3.admissionRevision(), revision, 'a new connection with different content reports a new revision');
  } finally { controller.abort(); await stream; }
});

test('one thread event moves the admission revision without serializing the other threads', async t => {
  const ready = Promise.withResolvers<void>(); let shellRequest = '';
  const provider = { instanceId: 'codex', driver: 'codex', status: 'ready', installed: true, enabled: true, models: [] };
  const f = fixtureRpc(t, request => {
    if (request.tag === 'orchestration.subscribeShell') { shellRequest = request.id; return [{ _tag: 'Chunk', requestId: request.id, values: [{ kind: 'snapshot', snapshot: v2Shell([v2Thread({ id: 'streaming' }), v2Thread({ id: 'untouched-a' }), v2Thread({ id: 'untouched-b' })]) }] }]; }
    if (request.tag === 'subscribeServerConfig') return [{ _tag: 'Chunk', requestId: request.id, values: [{ type: 'snapshot', config: { providers: [provider] } }] }];
    return [success(request)];
  }, true);
  const controller = new AbortController(), stream = f.t3.subscribe((item: any) => { if (item.kind === 'providers.updated') ready.resolve(); }, controller.signal);
  try {
    await ready.promise;
    const revision = f.t3.admissionRevision();
    assert.notEqual(revision, undefined);
    const stringify = t.mock.method(JSON, 'stringify');
    f.respond(shellRequest, { kind: 'thread.updated', sequence: 43, location: 'active', thread: v2Thread({ id: 'streaming', title: 'Renamed' }) }, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(f.t3.admissionRevision(), revision);
    assert.ok(!stringify.mock.calls.some(call => typeof call.result === 'string' && call.result.includes('untouched-')), 'a one-thread event cannot re-serialize every thread in the shell');
  } finally { controller.abort(); await stream; }
});

test('the HTTP shell is shared frozen without a copy and the archived merge leaves it unchanged', async t => {
  const { t3, requests } = fixtureT3(t, { '/api/orchestration/shell': () => json({ ...v2Shell([v2Thread({ id: 'active' })]), archivedThreads: [v2Thread({ id: 'archived' })] }) });
  const clone = t.mock.method(globalThis, 'structuredClone');
  const [merged, active] = await Promise.all([t3.shell(true), t3.shell()]);
  assert.deepEqual(merged.threads.map(thread => thread.id), ['active', 'archived']);
  assert.deepEqual(active.threads.map(thread => thread.id), ['active'], 'the merge builds its own list instead of extending the shared reading');
  assert.equal(requests.length, 1);
  assert.equal(clone.mock.callCount(), 0);
  assert.throws(() => { active.threads[0].title = 'changed'; }, TypeError);
});

for (const failure of ['disconnect', 'malformed', 'credential'] as const) test(`live projections lose trust after ${failure}`, async t => {
  const ready = Promise.withResolvers<void>(), invalid = Promise.withResolvers<void>(); let shellRequest = '';
  let errorSnapshot: ReturnType<T3['shell']> | undefined;
  const provider = { instanceId: 'codex', driver: 'codex', status: 'ready', installed: true, enabled: true, models: [] };
  const f = fixtureRpc(t, request => {
    if (request.tag === 'orchestration.subscribeShell') { shellRequest = request.id; return [{ _tag: 'Chunk', requestId: request.id, values: [{ kind: 'snapshot', snapshot: v2Shell([]) }] }]; }
    if (request.tag === 'subscribeServerConfig') return [{ _tag: 'Chunk', requestId: request.id, values: [{ version: 1, type: 'snapshot', config: { providers: [provider] } }] }];
    return [success(request)];
  }, true);
  const controller = new AbortController();
  const stream = f.t3.subscribe((item: any) => { if (item.kind === 'providers.updated') ready.resolve(); }, controller.signal, () => { if (failure === 'malformed') errorSnapshot = f.t3.shell(false, true); invalid.resolve(); });
  let reads = 0;
  t.mock.method(f.t3, 'request', async () => { reads++; return v2Shell([v2Thread({ id: 'fallback' })]); });
  try {
    await ready.promise;
    assert.equal(f.t3.peekProvider('codex')?.instanceId, 'codex');
    if (failure === 'disconnect') f.disconnect(false);
    else if (failure === 'credential') writeFileSync(f.t3.config.credentialFile, JSON.stringify({ token: 'rotated-fixture-token' }));
    else { f.respond(shellRequest, { kind: 'thread.updated', sequence: 43, location: 'active', thread: { id: 'incompatible' } }, true); await invalid.promise; await new Promise(resolve => setImmediate(resolve)); }
    const observed = failure === 'malformed' ? await errorSnapshot! : await f.t3.shell(false, true);
    assert.deepEqual(observed.threads.map(thread => thread.id), ['fallback'], 'error observers cannot consume the invalidated live snapshot');
    assert.equal(reads, 1, 'an untrusted shell must use the authoritative fallback');
    if (failure !== 'malformed') assert.equal(f.t3.peekProvider('codex'), undefined, 'old provider data cannot survive a physical disconnect or credential rotation');
  } finally { controller.abort(); await stream; }
});

test('a delayed quota refresh cannot replace a newer provider stream update', async t => {
  const ready = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(), changed = Promise.withResolvers<void>(); let configRequest = '', refreshRequest = '';
  const provider = { instanceId: 'codex', driver: 'codex', status: 'ready', installed: true, enabled: true, models: [], usageLimits: { checkedAt: new Date().toISOString(), windows: [{ id: 'weekly', usedPercent: 0 }] } };
  const f = fixtureRpc(t, request => {
    if (request.tag === 'orchestration.subscribeShell') return [{ _tag: 'Chunk', requestId: request.id, values: [{ kind: 'snapshot', snapshot: v2Shell([]) }] }];
    if (request.tag === 'subscribeServerConfig') { configRequest = request.id; return [{ _tag: 'Chunk', requestId: request.id, values: [{ type: 'snapshot', config: { providers: [provider] } }] }]; }
    if (request.tag === 'server.refreshProviders') { refreshRequest = request.id; entered.resolve(); return []; }
    return [success(request)];
  }, true);
  const controller = new AbortController(), stream = f.t3.subscribe((item: any) => { if (item.kind === 'providers.updated') { ready.resolve(); if (f.t3.peekProvider('codex')?.usageLimits?.windows[0]?.usedPercent === 100) changed.resolve(); } }, controller.signal);
  try {
    await ready.promise; const refresh = f.t3.provider('codex', true); await entered.promise;
    const exhausted = structuredClone(provider); exhausted.usageLimits.windows[0].usedPercent = 100;
    f.respond(configRequest, { type: 'providerStatuses', payload: { providers: [exhausted] } }, true);
    await changed.promise;
    f.respond(refreshRequest, { providers: [provider] }); await refresh;
    assert.equal(f.t3.peekProvider('codex')?.usageLimits?.windows[0]?.usedPercent, 100, 'the latest streamed exhaustion must win over an older refresh response');
  } finally { controller.abort(); await stream; }
});

test('a physically closed cached socket fails preflight and the next read gets a new scope', async t => {
  const provider = { instanceId: 'codex', driver: 'codex', status: 'ready', installed: true, enabled: true, models: [] };
  const f = fixtureRpc(t, request => [{ ...success(request), exit: { _tag: 'Success', value: { providers: [provider] } } }], true);
  const prepared = await f.t3.prepareLaunch();
  f.disconnect(false);
  assert.throws(() => prepared.check(), /closed/, 'physical state must fence reservation even before a close event arrives');
  assert.equal((await f.t3.provider('codex', true)).instanceId, 'codex');
  assert.equal(f.connections(), 2);
});

test('a worktree launch returns the run ID and workspace from the T3 receipt', async t => {
  const f = fixtureRpc(t, request => [{ ...success(request), exit: { _tag: 'Success', value: request.tag === 'orchestration.launchThread' ? {
    threadId: 'thread-1', projection: { thread: { branch: 'chore/APP-1', worktreePath: '/worktrees/app-1' }, runs: [{ id: 'run-1' }] }, resumed: false,
  } : null } }]);
  const prepared = await f.t3.prepareRun();
  try {
    const launch = prepared.prepare({ id: 'thread-1', projectId: 'project-1', title: 'APP-1', model: { instanceId: 'codex', model: 'fixture', options: [] },
      mode: 'auto', branch: 'chore/APP-1', baseRef: 'main', messageId: 'message-1', prompt: 'Fixture prompt' });
    assert.deepEqual(await launch.launch(), { id: 'thread-1', remoteRunId: 'run-1', branch: 'chore/APP-1', worktreePath: '/worktrees/app-1' });
  } finally { await prepared.close(); }
});

test('marked repository enrichment preserves shell ownership and the application cursor', async t => {
  const shell = v2Shell([v2Thread({ id: 'owned' })]);
  shell.projects.push({ id: 'other', title: 'Other', workspaceRoot: '/tmp/other' });
  let requestId = ''; const ready = Promise.withResolvers<void>();
  const f = fixtureRpc(t, request => {
    if (request.tag === 'orchestration.subscribeShell') { requestId = request.id; return [{ _tag: 'Chunk', requestId: request.id, values: [{ kind: 'snapshot', snapshot: shell }] }]; }
    if (request.tag === 'subscribeServerConfig') return [{ _tag: 'Chunk', requestId: request.id, values: [{ type: 'snapshot', config: { providers: [] } }] }];
    return [success(request)];
  }, true);
  const controller = new AbortController(), stream = f.t3.subscribe((item: any) => { if (item.kind === 'snapshot') ready.resolve(); }, controller.signal);
  t.mock.method(f.t3, 'request', async () => { assert.fail('valid enrichment must preserve the connected shell'); });
  try {
    await ready.promise;
    f.respond(requestId, { kind: 'snapshot', resolvedRepositoryIdentityRoots: ['/tmp/fixture-repo'], snapshot: { ...shell, snapshotSequence: 100, projects: [{ ...shell.projects[0], repositoryIdentity: { owner: 'fixture' } }], threads: [], archivedThreads: [] } }, true);
    await new Promise(resolve => setImmediate(resolve));
    const enriched = await f.t3.shell(false, true);
    assert.deepEqual(enriched.threads.map(thread => thread.id), ['owned'], 'partial enrichment cannot erase active ownership');
    assert.equal(enriched.projects.length, 2, 'unrelated projects remain in the shell');
    f.respond(requestId, { kind: 'thread.updated', sequence: 43, location: 'active', thread: v2Thread({ id: 'owned', title: 'Updated after enrichment' }) }, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.t3.shell()).threads[0].title, 'Updated after enrichment', 'enrichment must not advance the application cursor past unseen events');
  } finally { controller.abort(); await stream; }
});

test('quota refresh consumes the compact targeted reply without model rediscovery', async t => {
  const provider = { instanceId: 'codex', driver: 'codex', status: 'ready', installed: true, enabled: true, models: [{ slug: 'fixture-sol' }], usageLimits: { checkedAt: new Date().toISOString(), windows: [{ id: 'weekly', usedPercent: 1, windowDurationMins: 10080 }] } };
  const f = fixtureRpc(t, request => [{ ...success(request), exit: { _tag: 'Success', value: { providers: [provider] } } }], true);
  assert.equal((await f.t3.provider('codex', true)).instanceId, 'codex');
  const calls = f.requests();
  const refresh = calls.find(call => call.tag === 'server.refreshProviders')!;
  assert.notEqual((refresh.payload as any).refreshModels, true, 'quota must not enter global model-manifest refresh or rediscovery');
  assert.equal((refresh.payload as any).workspaceSnapshotsOnDemand, true);
  assert.equal(calls.filter(call => call.tag === 'server.getConfig').length, 0, 'connection handshake and refresh must not load the full server config');
});

test('cancelling one persistent RPC leaves sibling calls and the connection usable', async t => {
  const entered = Promise.withResolvers<void>();
  const f = fixtureRpc(t, request => { if ((request.payload as any)?.itemId === 'held') { entered.resolve(); return []; } return [{ ...success(request), exit: { _tag: 'Success', value: { item: null } } }]; }, true);
  const context = new ReadContext();
  const held = context.run(() => f.t3.turnItem('thread', 'held')).catch(error => error);
  await entered.promise;
  await f.t3.turnItem('thread', 'sibling');
  context.controller.abort(new Error('Fixture request cancelled'));
  assert.ok(await held);
  await f.t3.turnItem('thread', 'later');
  assert.equal(f.connections(), 1, 'caller cancellation must not close or recreate the shared socket');
});

test('an accepted RPC mutation drains after caller cancellation without replay', async t => {
  const entered = Promise.withResolvers<void>(); let requestId = '', settled = false;
  const f = fixtureRpc(t, request => { if ((request.payload as any)?.held) { requestId = request.id; entered.resolve(); return []; } return [success(request)]; }, true);
  const context = new ReadContext();
  const held = context.run(() => f.t3.dispatch({ held: true })).then(value => { settled = true; return value; });
  await entered.promise;
  context.controller.abort(new Error('Fixture caller cancelled'));
  try { await new Promise(resolve => setImmediate(resolve)); assert.equal(settled, false, 'an accepted writer must settle before its client can close'); }
  finally { f.respond(requestId, null); await held; }
  assert.equal(f.requests().filter(request => request.tag === 'orchestration.dispatchCommand').length, 1);
});

test('closing the RPC owner drains a submitted mutation before disposing its socket', async t => {
  const entered = Promise.withResolvers<void>(); let heldId = '', settled = false, closed = false, failed: unknown;
  const f = fixtureRpc(t, request => { if ((request.payload as any)?.held) { heldId = request.id; entered.resolve(); return []; } return [success(request)]; }, true);
  const mutation = f.t3.dispatch({ held: true }).then(value => { settled = true; return value; }, error => { failed = error; });
  await entered.promise;
  const closing = f.t3.close().then(() => { closed = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(closed, false, 'closing must retain ownership until the submitted write settles');
    assert.equal(settled, false);
  } finally { f.respond(heldId, null); await Promise.allSettled([mutation, closing]); }
  assert.equal(failed, undefined); assert.equal(settled, true); assert.equal(closed, true);
});

const summary = { threadId: 'thread-1', terminalId: 'setup-install-dependencies', cwd: '/worktree', worktreePath: '/worktree', status: 'running', pid: 42, exitCode: null, exitSignal: null, hasRunningSubprocess: false, label: 'fish', updatedAt: '2026-01-01T00:00:00.000Z' };
const snapshot = (terminals: unknown[]) => (request: { id: string }) => [{ _tag: 'Chunk', requestId: request.id, values: [{ type: 'snapshot', terminals }] }];

test('terminal cleanup reads the metadata snapshot and closes one terminal without deleting history', async t => {
  const { t3, requests } = fixtureRpc(t, request => request.tag === 'terminal.close' ? [success(request)] : snapshot([summary])(request));
  assert.deepEqual(await t3.terminals(), [summary]);
  await t3.closeTerminal('thread-1', 'setup-install-dependencies');
  assert.deepEqual(requests(), [
    { tag: 'subscribeTerminalMetadata', payload: {} },
    { tag: 'terminal.close', payload: { threadId: 'thread-1', terminalId: 'setup-install-dependencies', deleteHistory: false } },
  ]);
});

test('a malformed terminal snapshot is rejected', async t => {
  for (const reply of [snapshot([{ ...summary, hasRunningSubprocess: undefined }]), snapshot([{ ...summary, status: 'busy' }]), (request: { id: string }) => [{ _tag: 'Chunk', requestId: request.id, values: [{ type: 'upsert', terminal: summary }] }], (request: { id: string }) => [{ _tag: 'Exit', requestId: request.id, exit: { _tag: 'Success', value: null } }]]) {
    const { t3 } = fixtureRpc(t, reply);
    await assert.rejects(t3.terminals(), { name: 'ZodError' });
  }
});

// Model the public RPC server: internal thread.stop and malformed public commands are rejected.
function stopRpc(t: test.TestContext, projection: unknown, reject = false) {
  const { t3, requests } = fixtureRpc(t, request => {
    const parsed = publicStopCommand.safeParse(request.payload);
    if (request.tag !== 'orchestration.dispatchCommand' || !parsed.success || reject) return [{
      _tag: 'Exit', requestId: request.id, exit: { _tag: 'Failure', cause: [{ _tag: 'Fail', error: { _tag: 'StopRejected', message: 'Public stop rejected' } }] },
    }];
    return [success(request)];
  });
  const paths: string[] = [];
  t.mock.method(t3, 'request', async (path: string) => { paths.push(path); return { projection }; });
  return { t3, requests, paths };
}
const stopProjection = (runs: { id: string; status: string }[] = [], extra: Record<string, unknown> = {}) => ({
  thread: { id: 'thread-1', activeProviderThreadId: null, pullRequests: [] }, runs, providerThreads: [], turnItems: [], ...extra,
});
const watchedLink = { host: 'github.com', repository: 'fixture/repo', number: 1, source: 'explicit', watch: {} };

test('Stop resolves fresh work and emits only schema-valid public interruption commands', async t => {
  for (const status of ['preparing', 'starting', 'running', 'waiting']) {
    const { t3, requests, paths } = stopRpc(t, stopProjection([{ id: 'old-run', status: 'completed' }, { id: 'fresh-run', status }, { id: 'queued-run', status: 'queued' }]));
    await t3.stop('thread-1');
    assert.deepEqual(paths, ['/api/orchestration/threads/thread-1/bounded']);
    assert.equal(requests().length, 1);
    assert.deepEqual(publicStopCommand.parse(requests()[0].payload), { type: 'run.interrupt', commandId: (requests()[0].payload as any).commandId, threadId: 'thread-1', runId: 'fresh-run', holdQueue: true });
  }
});

test('Stop interrupts settled runs with pending provider work or active background items', async t => {
  for (const extra of [
    { providerThreads: [{ id: 'provider-1', pendingBackgroundTasks: [{ taskId: 'worker', kind: 'background_task' }] }] },
    ...['command_execution', 'dynamic_tool', 'subagent'].map(type => ({ turnItems: [{ id: 'item', type, status: 'running', runId: 'run-1' }] })),
    { turnItems: [{ id: 'item', type: 'command_execution', status: 'pending', runId: null }] },
    { turnItems: [{ id: 'item', type: 'subagent', status: 'waiting', runId: 'run-1' }] },
  ]) {
    const { t3, requests } = stopRpc(t, stopProjection([{ id: 'run-1', status: 'completed' }], extra));
    await t3.stop('thread-1');
    assert.equal((requests()[0].payload as any).runId, 'run-1');
    assert.equal(requests().length, 1);
  }
});

test('Stop treats queued-only, finished and excluded background work as no-ops without inventing runs', async t => {
  for (const projection of [
    stopProjection(), stopProjection([{ id: 'run-1', status: 'queued' }]), stopProjection([{ id: 'run-1', status: 'completed' }]),
    stopProjection([{ id: 'run-1', status: 'rolled_back' }], { providerThreads: [{ id: 'p', pendingBackgroundTasks: [{ taskId: 'abandoned' }] }] }),
    stopProjection([{ id: 'run-1', status: 'completed' }], { turnItems: [{ id: 'item', type: 'dynamic_tool', status: 'running', input: { persistent: true } }] }),
    stopProjection([{ id: 'old', status: 'rolled_back' }, { id: 'new', status: 'completed' }], { turnItems: [{ id: 'item', type: 'command_execution', status: 'running', runId: 'old' }] }),
    stopProjection([{ id: 'run-1', status: 'completed' }], { thread: { id: 'thread-1', activeProviderThreadId: 'current', pullRequests: [] }, providerThreads: [{ id: 'old', pendingBackgroundTasks: [{ taskId: 'stale' }] }] }),
    stopProjection([{ id: 'run-1', status: 'completed' }], { turnItems: [{ id: 'item', type: 'command_execution', status: 'completed' }] }),
  ]) {
    const { t3, requests } = stopRpc(t, projection);
    await t3.stop('thread-1');
    assert.deepEqual(requests(), []);
  }
});

test('Stop ends visible linked PR watches when no interruptible run owns background work', async t => {
  for (const runs of [[], [{ id: 'run-1', status: 'completed' }], [{ id: 'run-1', status: 'queued' }]]) {
    const { t3, requests } = stopRpc(t, stopProjection(runs, { thread: { id: 'thread-1', activeProviderThreadId: null, pullRequests: [watchedLink, { ...watchedLink, number: 2 }, { ...watchedLink, number: 3, watch: undefined }, { ...watchedLink, number: 4, source: 'stack-dismissed' }] } }));
    await t3.stop('thread-1');
    assert.deepEqual(requests().map(r => { const command = publicStopCommand.parse(r.payload); return [command.type, 'number' in command && command.number, 'watching' in command && command.watching]; }), [['thread.pull-request.watch', 1, false], ['thread.pull-request.watch', 2, false]]);
    assert.notEqual((requests()[0].payload as any).commandId, (requests()[1].payload as any).commandId);
  }
});

test('Stop propagates missing or incompatible projections and rejected or uncertain mutations without retry', async t => {
  for (const projection of [null, stopProjection([], { thread: { id: 'another-thread', activeProviderThreadId: null, pullRequests: [] } }), stopProjection([], { runs: undefined })]) {
    const { t3, requests } = stopRpc(t, projection);
    await assert.rejects(t3.stop('thread-1'));
    assert.deepEqual(requests(), []);
  }
  const publicServer = stopRpc(t, stopProjection());
  await assert.rejects(publicServer.t3.dispatch({ type: 'thread.stop', commandId: 'invalid-internal-command', threadId: 'thread-1' }));
  assert.equal(publicServer.requests().length, 1, 'the server rejects internal thread.stop');
  const { t3, requests } = stopRpc(t, stopProjection([{ id: 'run-1', status: 'running' }]), true);
  await assert.rejects(t3.stop('thread-1'));
  assert.equal(requests().length, 1, 'a rejected public RPC is not retried');
  let attempts = 0;
  t.mock.method(t3, 'dispatch', async () => { attempts++; throw new Error('Connection lost; outcome unknown'); });
  await assert.rejects(t3.stop('thread-1'), /outcome unknown/);
  assert.equal(attempts, 1);
});

test('Stop accepts work finishing before its fresh read and surfaces a dispatch race without retargeting', async t => {
  const { t3, requests } = stopRpc(t, stopProjection([{ id: 'run-1', status: 'completed' }]));
  await t3.stop('thread-1'); assert.deepEqual(requests(), []);
  t.mock.method(t3, 'request', async () => ({ projection: stopProjection([{ id: 'run-2', status: 'running' }]) }));
  let attempts = 0;
  t.mock.method(t3, 'dispatch', async (command: unknown) => { attempts++; assert.equal((command as any).runId, 'run-2'); throw new Error('Run finished during Stop'); });
  await assert.rejects(t3.stop('thread-1'), /Run finished/);
  assert.equal(attempts, 1, 'do not retry against a newer run');
});


test('Stop surfaces a missing thread without dispatching any mutation', async t => {
  const { t3, requests } = fixtureT3(t, {});
  let dispatched = false;
  t.mock.method(t3, 'dispatch', async () => { dispatched = true; });
  await assert.rejects(t3.stop('missing/thread'), /HTTP 404/);
  assert.equal(dispatched, false);
  assert.deepEqual(requests.map(r => r.path), ['/api/orchestration/threads/missing%2Fthread/bounded']);
});

test('activity and recent conversation share only pending reads of the same generation', async t => {
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  let count = 0;
  const { t3 } = fixtureT3(t, {
    '/api/orchestration/threads/t/bounded': () => {
      const turn = ++count;
      entered.resolve();
      return Object.assign(json({}), { json: async () => {
        await gate.promise;
        return { historyCursor: null, hasMoreHistory: false, projection: { messages: [], runtimeRequests: [], turnItems: [
          { id: 'msg', threadId: 't', ordinal: turn, type: 'user_message', startedAt: '2026-01-01T00:00:00Z' },
        ] } };
      } });
    },
  }, true);
  const reader = new ReadContext();
  const cancelled = reader.run(() => t3.detail('t'));
  await entered.promise;
  const page = t3.readConversation('t');
  reader.controller.abort();
  const aborted = assert.rejects(cancelled, { name: 'AbortError' });
  t3.invalidateShell();
  const fresh = t3.readConversation('t');
  gate.resolve();
  const [first, second] = await Promise.all([page, fresh, aborted]);
  assert.deepEqual([first.items[0].ordinal, second.items[0].ordinal], [1, 2]);
  await t3.detail('t');
  assert.equal(count, 3, 'settled reads expire immediately');
});
