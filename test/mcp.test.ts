import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { commandFor, refuseRunCaller, serveControl, type ControlCommand } from '../src/control.ts';
import { handleMcp } from '../src/mcp.ts';
import type { Job } from '../src/store.ts';
import type { Config } from '../src/config.ts';
import { createFactoryWeb, webSettings } from '../src/web.ts';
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
  const server = serveControl(dir, async command => await refuseRunCaller(command, jobs, threads) ?? (seen.push(command), { code: 0, data: { reason: 'dispatched' } }));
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
  const refusal = async (jobs: Job[], live: Live | Error) => ((await refuseRunCaller(dispatch, jobs, async () => { if (live instanceof Error) throw live; return live; }))?.data as { message: string } | undefined)?.message;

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

test('agent writes fail without a running scheduler instead of running locally', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await call(dir, 'stop_run', { jobId: 'job-1' });
  assert.equal(result.result.isError, true);
  assert.match(result.result.content[0].text, /not running/);
});

async function httpEndpoint(t: import('node:test').TestContext, enabled = true) {
  const { dir, seen } = await scheduler(t);
  const origin = 'https://factory.example.test';
  const settings = webSettings({
    FACTORY_AUTH_MODE: 'pairing', FACTORY_PUBLIC_ORIGIN: origin,
    FACTORY_WEB_SESSION_SECRET: 'a'.repeat(64), FACTORY_MCP_TOKEN: enabled ? 'b'.repeat(64) : undefined,
  });
  const server = createFactoryWeb({
    config: settings.config, secret: settings.secret, dataDir: dir, readState: () => ({}),
    mcp: settings.mcpToken ? { token: settings.mcpToken, config: () => { throw new Error('Use a socket-backed tool'); } } : undefined,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const post = (message: unknown, headers: Record<string, string> = {}, method = 'POST', path = '/mcp') => new Promise<Response>((resolve, reject) => {
    const req = request(`http://127.0.0.1:${address.port}${path}`, {
      method, headers: {
        Host: new URL(origin).host, Authorization: `Bearer ${settings.mcpToken}`,
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers,
      },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve(new Response(Buffer.concat(chunks).toString(), {
        status: res.statusCode, headers: Object.entries(res.headers).map(([key, value]) => [key, String(value)]),
      })));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? JSON.stringify(message) : undefined);
  });
  return { post, seen, webSecret: settings.secret };
}

const rpc = (id: number, method: string, params?: object) => ({ jsonrpc: '2.0', id, method, params });

test('MCP configuration requires a separate key and HTTPS for remote access', () => {
  const env = {
    FACTORY_AUTH_MODE: 'pairing', FACTORY_WEB_SESSION_SECRET: 'a'.repeat(64),
    FACTORY_MCP_TOKEN: 'b'.repeat(64),
  };
  assert.equal(webSettings(env).mcpToken, env.FACTORY_MCP_TOKEN, 'loopback HTTP still works');
  assert.throws(() => webSettings({ ...env, FACTORY_MCP_TOKEN: env.FACTORY_WEB_SESSION_SECRET }), /separate/);
  assert.throws(() => webSettings({ ...env, FACTORY_MCP_TOKEN: 'too-short' }), /32-byte/);
  assert.throws(() => webSettings({ ...env, FACTORY_PUBLIC_ORIGIN: 'http://192.168.1.20:3848' }), /HTTPS/);
});

test('HTTP MCP requires its own token and rejects foreign hosts and origins before tools run', async t => {
  const { post, seen, webSecret } = await httpEndpoint(t);
  const dispatch = rpc(1, 'tools/call', { name: 'dispatch', arguments: { ticket: 'FIX-7' } });
  for (const [headers, status] of [
    [{ Authorization: '' }, 401],
    [{ Authorization: `Bearer ${webSecret}` }, 401],
    [{ Host: 'foreign.example.test' }, 403],
    [{ Origin: 'https://foreign.example.test' }, 403],
  ] satisfies [Record<string, string>, number][]) {
    const response = await post(dispatch, headers);
    assert.equal(response.status, status);
    if (status === 401) assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer /);
    await response.text();
  }
  assert.deepEqual(seen, []);
  const browserApi = await post(undefined, {}, 'GET', '/api/state');
  assert.equal(browserApi.status, 401, 'the MCP token is not a web credential');
  await browserApi.text();
  const disabled = await httpEndpoint(t, false);
  const response = await disabled.post(dispatch);
  assert.equal(response.status, 404);
  await response.text();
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
  assert.deepEqual(seen, [{ type: 'dispatch', options: { manual: true, agent: true, ticket: 'FIX-7' } }]);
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
  const call = rpc(2, 'tools/call', { name: 'get_ticket', arguments: { key: 'fix-7' }, _meta });
  const mismatched = await post(call, { ...headers('tools/call'), 'Mcp-Name': 'stop_run' });
  assert.equal(mismatched.status, 400);
  assert.equal((await mismatched.json()).error.code, -32020);
  assert.deepEqual(seen, []);
  const called = await post(call, { ...headers('tools/call'), 'Mcp-Name': 'get_ticket' });
  assert.equal(called.status, 200);
  assert.equal((await called.json()).result.resultType, 'complete');
  assert.deepEqual(seen, [{ type: 'ticket', key: 'FIX-7', agent: true }]);
});
