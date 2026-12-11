import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { commandFor, refuseRunCaller, serveControl, type ControlCommand } from '../src/control.ts';
import { handleMcp } from '../src/mcp.ts';
import type { Job } from '../src/store.ts';
import type { Config } from '../src/config.ts';
import { createFactoryWeb, webSettings } from '../src/web.ts';
import { PERMISSIONS, Tokens } from '../src/tokens.ts';
import { log, safeError } from '../src/scheduler.ts';
import { dispatchFixture } from './dispatch-fixture.ts';

const call = (stateDir: string, name: string, args: unknown, config?: Config) => handleMcp(stateDir, { id: 1, method: 'tools/call', params: { name, arguments: args } }, () => config!) as Promise<{ result: { isError?: true; content: { text: string }[] } }>;

test('factory_status reads its fields from the Store, with each run labelled and without its prompt', async t => {
  const f = dispatchFixture(t);
  await f.run();
  const result = await call(f.c.stateDir, 'factory_status', {}, f.c);
  assert.equal(result.result.isError, undefined, result.result.content[0].text);
  const status = JSON.parse(result.result.content[0].text);
  assert.deepEqual(Object.keys(status), ['enabled', 'concurrency', 'work', 'decision', 'upNext', 'plans', 'jobs', 'recent']);
  assert.deepEqual(status.concurrency, f.c.concurrency);
  assert.deepEqual(status.jobs.map((job: Job & { label: string }) => [job.id, job.label]), f.store.jobs().map(job => [job.id, job.ticketKey]));
  assert.ok(status.jobs.length && status.jobs.every((job: Job) => !('command' in job)));
});

type Live = { id: string; worktreePath: string | null }[];
async function scheduler(t: import('node:test').TestContext, jobs: Job[] = [], threads: () => Promise<Live> = async () => []) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-mcp-')), seen: ControlCommand[] = [];
  // The service's own refusal runs before anything is queued; only accepted commands reach `seen`.
  const server = serveControl(dir, async command => await refuseRunCaller(command, () => jobs, threads) ?? (seen.push(command), { code: 0, data: { reason: 'dispatched' } }));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise(resolve => server.once('listening', resolve));
  return { dir, seen };
}

test('agent dispatch without overrides reaches the scheduler as an agent request', async t => {
  const { dir, seen } = await scheduler(t);
  const ok = await call(dir, 'dispatch', { ticket: 'fix-7', chain: 'all' });
  assert.equal(ok.result.isError, undefined);
  assert.deepEqual(seen, [{ type: 'dispatch', options: { manual: true, agent: true, ticket: 'FIX-7', chain: 'all' } }]);
});

test('an owner session overrides limits, model and provider with the same command as the CLI', async t => {
  const { dir, seen } = await scheduler(t);
  const cases: [Record<string, unknown>, string[]][] = [
    [{ ticket: 'FIX-7', overrideLimits: true, chain: 'all' }, ['--ticket', 'FIX-7', '--chain', 'all', '--override-limits']],
    [{ epic: 'epic-1', overrideLimits: ['idle', 'labels'], model: 'opus' }, ['--epic', 'epic-1', '--override', 'idle,labels', '--model', 'opus']],
    [{ ticket: 'FIX-7', provider: 'codex' }, ['--ticket', 'FIX-7', '--provider', 'codex']],
    [{ ticket: 'FIX-7', provider: 'antigravity' }, ['--ticket', 'FIX-7', '--provider', 'antigravity']],
  ];
  for (const [args, cli] of cases) {
    const ok = await call(dir, 'dispatch', args);
    assert.equal(ok.result.isError, undefined, ok.result.content[0].text);
    assert.deepEqual(seen.at(-1), { ...commandFor(['dispatch', ...cli]), callerCwd: process.cwd() });
  }
  assert.equal((await call(dir, 'dispatch', { ticket: 'FIX-7', overrideLimits: ['quota'] })).result.isError, true);
});

test('a factory run cannot override from its worktree, symlinked paths included', async t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-mcp-run-')), worktree = join(root, 'worktree'), link = join(root, 'link'), owner = join(root, 'owner');
  mkdirSync(join(worktree, 'src'), { recursive: true }); mkdirSync(owner); symlinkSync(worktree, link);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const job = (id: string, state: Job['state'], worktreePath?: string) => ({ id, threadId: `thread-${id}`, state, ...worktreePath ? { thread: { worktreePath } } : {} }) as Job;
  const { dir, seen } = await scheduler(t, [job('run-1', 'running', link), job('old', 'complete', root)]);
  const dispatch = { type: 'dispatch' as const, callerCwd: owner, options: { manual: true, ticket: 'FIX-7', overrideLimits: true } };
  const refusal = async (jobs: Job[], live: Live | Error) => ((await refuseRunCaller(dispatch, () => jobs, async () => { if (live instanceof Error) throw live; return live; }))?.data as { message: string } | undefined)?.message;

  for (const cwd of [worktree, join(link, 'src')]) {
    t.mock.method(process, 'cwd', () => cwd);
    const refused = await call(dir, 'dispatch', { ticket: 'FIX-7', overrideLimits: true });
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /run-1/);
  }
  assert.equal(seen.length, 0, 'a refused override queues nothing');
  // A run launched since the last reconcile has no snapshot; T3's live binding still names its worktree.
  assert.match(await refusal([job('new', 'running')], [{ id: 'thread-new', worktreePath: owner }]) ?? '', /inside run new's worktree/);
  assert.match(await refusal([job('new', 'dispatching')], []) ?? '', /run new's worktree is not known yet/, 'an unknown worktree fails closed');
  await assert.rejects(refusal([job('run-1', 'running', worktree)], new Error('T3 unreachable')), /T3 unreachable/);
  assert.equal(await refusal([job('run-1', 'running', `${owner}-other`)], []), undefined, 'a sibling path is outside the worktree');
  assert.equal(await refusal([job('old', 'dismissed', owner)], new Error('not read')), undefined, 'finished runs do not hold their worktree');
});

test('an upstream review cannot queue an Epic from its worktree; dry runs, other runs and the owner can', async t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-mcp-epic-')), review = join(root, 'review'), link = join(root, 'link'), fix = join(root, 'fix'), owner = join(root, 'owner');
  mkdirSync(join(review, 'src'), { recursive: true }); mkdirSync(fix); mkdirSync(owner); symlinkSync(review, link);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const job = (id: string, kind: Job['kind'], worktreePath?: string) => ({ id, kind, threadId: `thread-${id}`, state: 'running', ...worktreePath ? { thread: { worktreePath } } : {} }) as Job;
  // A ticket run whose worktree is not known yet must not refuse anyone's Epic.
  const { dir, seen } = await scheduler(t, [job('review', 'upstream', link), job('fix', 'ticket', fix), job('new', 'ticket')]);
  const dispatchFrom = (cwd: string, args: Record<string, unknown>) => { t.mock.method(process, 'cwd', () => cwd); return call(dir, 'dispatch', args); };

  for (const cwd of [review, join(link, 'src')]) {
    const refused = await dispatchFrom(cwd, { epic: 'epic-1' });
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /Upstream reviews cannot queue an Epic: the caller is inside run review's worktree/);
  }
  // An empty model adds no --model, but the request is still the owner's and keeps the override rule.
  const emptyModel = await dispatchFrom(fix, { ticket: 'fix-7', model: '' });
  assert.equal(emptyModel.result.isError, true);
  assert.match(emptyModel.result.content[0].text, /Factory runs cannot override limits or choose a model or provider: the caller is inside run fix's worktree/);
  assert.equal(seen.length, 0, 'a refused Epic or owner request queues nothing');
  for (const [cwd, args] of [[review, { epic: 'epic-1', dryRun: true }], [fix, { epic: 'epic-1' }], [owner, { epic: 'epic-1' }], [review, { ticket: 'fix-7' }]] as const) {
    const ok = await dispatchFrom(cwd, args);
    assert.equal(ok.result.isError, undefined, ok.result.content[0].text);
  }
  assert.deepEqual(seen, [
    { type: 'dispatch', callerCwd: review, options: { manual: true, agent: true, epic: 'epic-1', dryRun: true } },
    { type: 'dispatch', callerCwd: fix, options: { manual: true, agent: true, epic: 'epic-1' } },
    { type: 'dispatch', callerCwd: owner, options: { manual: true, agent: true, epic: 'epic-1' } },
    { type: 'dispatch', options: { manual: true, agent: true, ticket: 'FIX-7' } },
  ]);
  const epic = { type: 'dispatch' as const, callerCwd: owner, options: { manual: true, agent: true, epic: 'epic-1' } };
  assert.match(((await refuseRunCaller(epic, () => [job('pending', 'upstream')], async () => []))?.data as { message: string } | undefined)?.message ?? '',
    /Upstream reviews cannot queue an Epic: run pending's worktree is not known yet/, 'an upstream run with an unknown worktree fails closed');
});

test('agent writes fail without a running scheduler instead of running locally', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await call(dir, 'stop_run', { jobId: 'job-1' });
  assert.equal(result.result.isError, true);
  assert.match(result.result.content[0].text, /not running/);
});

type Fixture = Awaited<ReturnType<typeof httpEndpoint>>;
// The web server over a scheduler socket, with an in-memory token store and a clock the test moves.
// `full` is a token granted every permission, sent by default.
async function httpEndpoint(t: import('node:test').TestContext, origin = 'https://factory.example.test') {
  const { dir, seen } = await scheduler(t);
  const settings = webSettings({ FACTORY_AUTH_MODE: 'pairing', FACTORY_PUBLIC_ORIGIN: origin, FACTORY_WEB_SESSION_SECRET: 'a'.repeat(64) });
  const db = new DatabaseSync(':memory:'), clock = { now: Date.parse('2026-12-04T12:00:00Z') };
  const tokens = new Tokens(db, () => clock.now);
  const server = createFactoryWeb({
    config: settings.config, secret: settings.secret, dataDir: dir, readState: () => ({}), tokens, now: () => clock.now,
    mcp: settings.mcp ? { config: () => { throw new Error('Use a socket-backed tool'); } } : undefined,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let auth = '';
  const send = (path: string, method: string, body: unknown, headers: Record<string, string>) => new Promise<Response>((resolve, reject) => {
    const req = request(`http://127.0.0.1:${address.port}${path}`, {
      method, headers: { Host: new URL(origin).host, Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(chunks).toString(), {
        status: res.statusCode, headers: Object.entries(res.headers).map(([key, value]): [string, string] => [key, String(value)]),
      })));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const post = (message: unknown, headers: Record<string, string> = {}, method = 'POST', path = '/mcp') => send(path, method, method === 'POST' ? message : undefined, headers);
  const full = tokens.create({ name: 'full', permissions: [...PERMISSIONS] });
  auth = `Bearer ${full.secret}`;
  const as = (secret: string) => ({ Authorization: `Bearer ${secret}` });
  // A paired device's session, as the owner holds it.
  const owner = async () => {
    const paired = await (await send('/api/pair', 'POST', {}, { Authorization: `Bearer ${settings.secret}` })).json() as { url: string };
    const session = await send('/api/session', 'POST', { code: new URL(paired.url).hash.slice(6) }, { Origin: origin, Authorization: '' });
    const cookie = session.headers.get('set-cookie')!.split(';')[0];
    return (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => send(path, method, body, { Cookie: cookie, Origin: origin, Authorization: '', ...headers });
  };
  return { post, send, seen, webSecret: settings.secret, tokens, db, clock, full, as, owner };
}
const toolNames = ['factory_status', 'get_ticket', 'dispatch', 'stop_run', 'dismiss_run', 'cancel_plan', 'dismiss_plan_ticket', 'order_plans'];
const callAs = async (f: Fixture, secret: string, name: string) => {
  const args = { get_ticket: { key: 'FIX-7' }, stop_run: { jobId: 'job-1' }, dismiss_run: { jobId: 'job-1' }, cancel_plan: { planId: 'plan-1' }, dismiss_plan_ticket: { planId: 'plan-1', taskId: 'task-1' }, order_plans: { planIds: ['plan-1'] } }[name] ?? {};
  const response = await f.post(rpc(1, 'tools/call', { name, arguments: args }), f.as(secret));
  assert.equal(response.status, 200);
  return (await response.json()).result as { isError?: true; content: { text: string }[] };
};

const rpc = (id: number, method: string, params?: object) => ({ jsonrpc: '2.0', id, method, params });

test('/mcp is served over HTTPS or loopback, and FACTORY_MCP_TOKEN is no longer read', () => {
  const env = { FACTORY_AUTH_MODE: 'pairing', FACTORY_WEB_SESSION_SECRET: 'a'.repeat(64), FACTORY_MCP_TOKEN: 'not-a-token' };
  assert.equal(webSettings(env).mcp, true, 'loopback HTTP still works');
  assert.equal(webSettings({ ...env, FACTORY_PUBLIC_ORIGIN: 'https://factory.example.test' }).mcp, true);
  assert.equal(webSettings({ ...env, FACTORY_PUBLIC_ORIGIN: 'http://192.168.1.20:3848' }).mcp, false);
  assert.ok(!('mcpToken' in webSettings(env)));
});

test('HTTP MCP accepts an active API token and rejects other credentials, hosts and origins before tools run', async t => {
  const f = await httpEndpoint(t);
  const dispatch = rpc(1, 'tools/call', { name: 'dispatch', arguments: { ticket: 'FIX-7' } });
  const revoked = f.tokens.create({ name: 'revoked', permissions: ['dispatch'] });
  f.tokens.revoke(revoked.token.id);
  for (const [headers, status] of [
    [{ Authorization: '' }, 401],
    [f.as(`t3f_${'A'.repeat(43)}`), 401],
    [f.as(revoked.secret), 401],
    [{ Authorization: `Bearer ${f.webSecret}` }, 401],
    [{ Host: 'foreign.example.test' }, 403],
    [{ Origin: 'https://foreign.example.test' }, 403],
  ] satisfies [Record<string, string>, number][]) {
    const response = await f.post(dispatch, headers);
    assert.equal(response.status, status, JSON.stringify(headers));
    if (status === 401) assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer /);
    await response.text();
  }
  assert.deepEqual(f.seen, []);
  const accepted = await f.post(dispatch);
  assert.equal(accepted.status, 200);
  assert.deepEqual(JSON.parse((await accepted.json()).result.content[0].text), { reason: 'dispatched' });
  // With no token issued, every request is refused.
  const empty = await httpEndpoint(t);
  empty.tokens.revoke(empty.full.token.id);
  for (const message of [rpc(1, 'tools/list'), rpc(2, 'initialize', { protocolVersion: '2025-11-25' })]) {
    const response = await empty.post(message);
    assert.equal(response.status, 401);
    await response.text();
  }
  const remote = await httpEndpoint(t, 'http://192.168.1.20:3848');
  const unserved = await remote.post(dispatch, { Host: '192.168.1.20:3848' });
  assert.equal(unserved.status, 404, 'plain HTTP off loopback serves no MCP');
  await unserved.text();
});

test('a token lists every tool and calls only the tools its permissions grant', async t => {
  const f = await httpEndpoint(t);
  const none = f.tokens.create({ name: 'none', permissions: [] });
  const listed = await (await f.post(rpc(1, 'tools/list'), f.as(none.secret))).json();
  assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), toolNames);
  const grants: Record<string, string[]> = { read: ['factory_status', 'get_ticket'], dispatch: ['dispatch'], stop: ['stop_run'], dismiss: ['dismiss_run'], plans: ['cancel_plan', 'dismiss_plan_ticket', 'order_plans'] };
  assert.deepEqual(Object.keys(grants), [...PERMISSIONS]);
  for (const name of toolNames) {
    const refused = await callAs(f, none.secret, name);
    const needed = Object.keys(grants).find(p => grants[p].includes(name));
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, new RegExp(`lacks the ${needed} permission`), name);
  }
  for (const [permission, unlocked] of Object.entries(grants)) {
    const { secret } = f.tokens.create({ name: permission, permissions: [permission] });
    for (const name of toolNames) {
      const result = await callAs(f, secret, name);
      assert.equal(/lacks the \w+ permission/.test(result.content[0].text), !unlocked.includes(name), `${permission} on ${name}: ${result.content[0].text}`);
    }
  }
  assert.deepEqual(f.seen.map(command => command.type), ['ticket', 'dispatch', 'job-stop', 'job-dismiss', 'plan-cancel', 'plan-dismiss', 'plan-order']);
});

test('owner changes to a token apply on its next request', async t => {
  const f = await httpEndpoint(t);
  const call = await f.owner();
  const created = await call('/api/tokens', 'POST', { name: 'laptop', permissions: [] });
  assert.equal(created.status, 201);
  const { token, secret } = await created.json();
  assert.equal((await callAs(f, secret, 'stop_run')).isError, true);
  const updated = await call(`/api/tokens/${token.id}`, 'PUT', { name: 'laptop', permissions: ['stop'] });
  assert.equal(updated.status, 200);
  assert.deepEqual((await updated.json()).token.permissions, ['stop']);
  assert.doesNotMatch((await callAs(f, secret, 'stop_run')).content[0].text, /lacks/);
  const regenerated = await call(`/api/tokens/${token.id}/regenerate`, 'POST', {});
  const fresh = await regenerated.json();
  assert.equal(fresh.token.id, token.id);
  assert.deepEqual(fresh.token.permissions, ['stop']);
  assert.notEqual(fresh.secret, secret);
  assert.equal((await f.post(rpc(1, 'tools/list'), f.as(secret))).status, 401, 'the old secret stops at once');
  assert.equal((await f.post(rpc(1, 'tools/list'), f.as(fresh.secret))).status, 200);
  const revoked = await call(`/api/tokens/${token.id}`, 'DELETE');
  assert.equal(revoked.status, 204);
  assert.equal((await f.post(rpc(1, 'tools/list'), f.as(fresh.secret))).status, 401, 'a revoked token stops at once');
  assert.equal((await call(`/api/tokens/${token.id}`, 'DELETE')).status, 404);
  assert.equal((await call('/api/tokens', 'POST', { name: 'laptop', permissions: ['read'] })).status, 201, 'revoking frees the name');
});

test('the token API is the owner\'s: it returns a secret once and never a hash, and refuses API tokens', async t => {
  const f = await httpEndpoint(t);
  const call = await f.owner();
  const created = await (await call('/api/tokens', 'POST', { name: 'ci', permissions: ['read', 'dispatch'] })).json();
  assert.match(created.secret, /^t3f_[A-Za-z0-9_-]{43}$/);
  const rows = f.db.prepare('SELECT * FROM api_tokens WHERE id = ?').all(created.token.id);
  assert.equal(rows.length, 1);
  assert.ok(Object.values(rows[0]).every(value => value !== created.secret && !String(value).includes(created.secret.slice(4))), 'the row holds no secret');
  assert.equal(rows[0].hash, createHash('sha256').update(created.secret).digest('hex'));
  const listed = await (await call('/api/tokens')).json();
  assert.deepEqual(listed.map((token: object) => Object.keys(token).sort()), [['createdAt', 'id', 'lastUsedAt', 'name', 'permissions'], ['createdAt', 'id', 'lastUsedAt', 'name', 'permissions']]);
  assert.ok(!JSON.stringify(listed).includes(created.secret) && !JSON.stringify(listed).includes(rows[0].hash as string));
  const admin = await f.send('/api/tokens', 'GET', undefined, { Authorization: `Bearer ${f.webSecret}` });
  assert.equal(admin.status, 200, 'the admin bearer manages tokens in pairing mode');
  await admin.text();
  assert.equal((await f.send('/api/tokens', 'GET', undefined, { Authorization: '' })).status, 401);
  assert.equal((await call(`/api/tokens/${created.token.id}`, 'DELETE', undefined, { Origin: 'https://foreign.example.test' })).status, 403);
  // Every API token, whatever it is granted, is refused outside /mcp.
  const id = created.token.id;
  for (const [path, method, body] of [['/api/tokens', 'GET'], ['/api/tokens', 'POST', { name: 'mine', permissions: [...PERMISSIONS] }], [`/api/tokens/${id}`, 'PUT', { name: 'x', permissions: [...PERMISSIONS] }],
    [`/api/tokens/${id}/regenerate`, 'POST', {}], [`/api/tokens/${id}`, 'DELETE'], ['/api/state', 'GET'], ['/api/session', 'POST', { code: 'x' }], ['/', 'GET'], ['/settings/tokens', 'GET']] as [string, string, unknown?][]) {
    for (const secret of [f.full.secret, created.secret]) {
      const response = await f.send(path, method, body, { ...f.as(secret), Origin: 'https://factory.example.test' });
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.equal(response.headers.get('set-cookie'), null);
      await response.text();
    }
  }
  assert.deepEqual(f.tokens.list().map(token => token.name), ['full', 'ci'], 'no token changed');
});

test('the token API returns field errors for names and permissions', async t => {
  const f = await httpEndpoint(t);
  const call = await f.owner();
  const { token } = await (await call('/api/tokens', 'POST', { name: 'laptop', permissions: [] })).json();
  for (const [path, method, body, fields] of [
    ['/api/tokens', 'POST', { name: '  ', permissions: [] }, ['name']],
    ['/api/tokens', 'POST', { name: 'x'.repeat(101), permissions: [] }, ['name']],
    ['/api/tokens', 'POST', { name: 'full', permissions: [] }, ['name']],
    ['/api/tokens', 'POST', { name: 'phone', permissions: ['read', 'admin'] }, ['permissions']],
    [`/api/tokens/${token.id}`, 'PUT', { name: 'full', permissions: ['own'] }, ['permissions']],
    [`/api/tokens/${token.id}`, 'PUT', { name: 'full', permissions: [] }, ['name']],
  ] as [string, string, object, string[]][]) {
    const response = await call(path, method, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.deepEqual(Object.keys((await response.json()).fields), fields, JSON.stringify(body));
  }
  assert.equal((await call(`/api/tokens/${token.id}`, 'PUT', { name: 'laptop', permissions: [] })).status, 200, 'a token keeps its own name');
});

test('a token records its last use at most once a minute', () => {
  const db = new DatabaseSync(':memory:'), clock = { now: Date.parse('2026-12-04T12:00:00Z') };
  const tokens = new Tokens(db, () => clock.now), { token, secret } = tokens.create({ name: 'cli', permissions: [] });
  const stored = () => db.prepare('SELECT last_used_at FROM api_tokens WHERE id = ?').get(token.id)!.last_used_at;
  let writes = 0;
  db.function('count_write', () => ++writes);
  db.exec("CREATE TRIGGER count_use AFTER UPDATE OF last_used_at ON api_tokens BEGIN SELECT count_write(); END");
  assert.equal(token.lastUsedAt, null);
  assert.equal(tokens.authenticate(secret)?.lastUsedAt, '2026-12-04T12:00:00.000Z');
  clock.now += 59_000;
  assert.equal(tokens.authenticate(secret)?.lastUsedAt, '2026-12-04T12:00:00.000Z');
  assert.equal(writes, 1);
  clock.now += 1_000;
  tokens.authenticate(secret);
  assert.equal(stored(), '2026-12-04T12:01:00.000Z');
  assert.equal(writes, 2);
});

test('logs redact an API token secret', t => {
  const secret = `t3f_${'Ab-_'.repeat(10)}xyz`, lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  log('mcp', { message: `client sent ${secret}` });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(secret) && lines[0].includes('[redacted token]'), lines[0]);
  assert.ok(!safeError(new Error(`rejected ${secret}`)).includes(secret));
});

test('Streamable HTTP legacy clients initialize and dispatch with agent limits', async t => {
  const { post, seen } = await httpEndpoint(t);
  const initialized = await post(rpc(1, 'initialize', { protocolVersion: '2025-11-25' }));
  assert.equal(initialized.status, 200);
  assert.equal(initialized.headers.get('mcp-session-id'), null);
  assert.equal((await initialized.json()).result.protocolVersion, '2025-11-25');
  // The March revision required receiving batches. Negotiate a single-message revision instead.
  const fallback = await post(rpc(5, 'initialize', { protocolVersion: '2025-03-26' }));
  assert.equal((await fallback.json()).result.protocolVersion, '2025-11-25');
  const headers = { 'MCP-Protocol-Version': '2025-11-25' };
  const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, headers);
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), '');
  const stream = await post(undefined, headers, 'GET');
  assert.equal(stream.status, 405);
  assert.equal(stream.headers.get('allow'), 'POST');
  await stream.text();
  const listed = await (await post(rpc(2, 'tools/list'), headers)).json();
  const dispatch = listed.result.tools.find((tool: { name: string }) => tool.name === 'dispatch');
  for (const field of ['overrideLimits', 'model', 'provider']) assert.ok(!Object.hasOwn(dispatch.inputSchema.properties, field));
  for (const args of [{ overrideLimits: true }, { model: 'auto' }, { provider: 'codex' }]) {
    const refused = await (await post(rpc(3, 'tools/call', { name: 'dispatch', arguments: args }), headers)).json();
    assert.equal(refused.result.isError, true);
  }
  const dispatched = await (await post(rpc(4, 'tools/call', { name: 'dispatch', arguments: { ticket: 'fix-7' } }), headers)).json();
  assert.deepEqual(JSON.parse(dispatched.result.content[0].text), { reason: 'dispatched' });
  await post(rpc(6, 'tools/call', { name: 'dispatch', arguments: { epic: 'epic-1' } }), headers);
  // The web server's working directory says nothing about the caller, so HTTP dispatches never send one.
  assert.deepEqual(seen, [{ type: 'dispatch', options: { manual: true, agent: true, ticket: 'FIX-7' } }, { type: 'dispatch', options: { manual: true, agent: true, epic: 'epic-1' } }]);
});

test('current Streamable HTTP clients discover tools without an initialize handshake', async t => {
  const { post, seen } = await httpEndpoint(t);
  const version = '2026-07-28';
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const headers = (method: string) => ({ 'MCP-Protocol-Version': version, 'Mcp-Method': method });
  const discovered = await (await post(rpc(1, 'server/discover', { _meta }), headers('server/discover'))).json();
  assert.equal(discovered.result.resultType, 'complete');
  assert.ok(discovered.result.supportedVersions.includes(version));
  assert.deepEqual(discovered.result.capabilities, { tools: {} });
  assert.equal(discovered.result.ttlMs, 0);
  assert.equal(discovered.result.cacheScope, 'private');
  const listed = await (await post(rpc(2, 'tools/list', { _meta }), headers('tools/list'))).json();
  assert.equal(listed.result.resultType, 'complete');
  assert.equal(listed.result.ttlMs, 0);
  assert.equal(listed.result.cacheScope, 'private');
  assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), toolNames);
  const call = rpc(3, 'tools/call', { name: 'get_ticket', arguments: { key: 'fix-7' }, _meta });
  const mismatched = await post(call, { ...headers('tools/call'), 'Mcp-Name': 'stop_run' });
  assert.equal(mismatched.status, 400);
  assert.equal((await mismatched.json()).error.code, -32020);
  assert.deepEqual(seen, []);
  const called = await post(call, { ...headers('tools/call'), 'Mcp-Name': 'get_ticket' });
  assert.equal(called.status, 200);
  assert.equal((await called.json()).result.resultType, 'complete');
  assert.deepEqual(seen, [{ type: 'ticket', key: 'FIX-7', agent: true }]);
});
