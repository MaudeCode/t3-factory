import test from 'node:test';
import assert from 'node:assert/strict';

const saved = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { value: {
  getItem: (key: string) => saved.get(key) ?? null,
  setItem: (key: string, value: string) => saved.set(key, value),
  removeItem: (key: string) => saved.delete(key),
}, configurable: true });

// The browser store and helpers run unchanged in Node: no DOM is touched until a view renders.
const store = await import('../web/lib/store.js');
const { api } = await import('../web/lib/api.js');
const { coerce, isBackdropClick, selectPosition, moveItem, decisionSentence, until, ago } = await import('../web/lib/format.js');
const { confirmation, confirmAction, finishConfirmation } = await import('../web/lib/confirmation.js');

const fixture = () => ({
  config: {
    enabled: true,
    concurrency: { claude: 1, codex: 1 },
    models: [{ id: 'm1', name: 'Original', automatic: true, maxDifficulty: 'high', model: { instanceId: 'codex', model: 'x', options: [] } }],
    projects: [{ name: 'Fixture', trackerProjectId: 'p', readyStatuses: ['todo'], doneStatuses: ['done'], priorityLabels: ['security', 'compatibility'] }],
  },
  status: { jobs: [] },
});

const turn = () => new Promise<void>(resolve => setImmediate(resolve));
test('provider quota displays use the newest matching snapshot and prefer the live stream on ties', () => {
  const old = { driver: 'claudeAgent', capturedAt: '2026-10-31T10:00:00Z', windows: [{ name: 'fiveHour' }] };
  const fresh = { driver: 'claudeAgent', capturedAt: '2026-10-31T12:00:00Z', windows: [{ name: 'weekly' }] };
  try {
    for (const [direct, streamed, expected] of [[old, fresh, fresh], [fresh, old, fresh], [fresh, { ...old, capturedAt: fresh.capturedAt }, null], [{ ...old, capturedAt: 'invalid' }, fresh, fresh]]) {
      store.status.value = { decision: { quota: direct }, streams: [{ driver: 'claudeAgent', quota: streamed }] };
      assert.equal(store.quotaFor('claudeAgent'), expected ?? streamed);
      assert.equal(store.quotaFor('codex'), undefined, 'another provider cannot supply this allowance');
    }
    store.status.value = { decision: { quota: fresh } };
    assert.equal(store.quotaFor('claudeAgent'), fresh, 'a decision remains usable before a stream reading');
    store.status.value = {};
    assert.equal(store.quotaFor('claudeAgent'), undefined);
  } finally { store.status.value = {}; }
});
test('the Runs list merges live jobs into history by ID and counts every row', async () => {
  const { runsList } = await import('../web/lib/format.js');
  const run = (id: string, state: string, createdAt: string, extra = {}) => ({ id, label: id, state, createdAt, providerDriver: 'codex', ...extra });
  const history = [run('a', 'complete', '2026-01-01'), run('b', 'complete', '2026-01-02'), run('c', 'dismissed', '2026-01-03')];
  const jobs = [run('b', 'running', '2026-01-02'), run('d', 'waiting', '2026-01-01'), run('e', 'running', '2026-01-04', { providerDriver: 'claudeAgent' })];
  const open = runsList(history, jobs, { state: 'open' });
  const ids = (rows: { id: string }[]) => rows.map(j => j.id);
  assert.deepEqual(open.all.map((j: { id: string; state: string }) => `${j.id}:${j.state}`).sort(), ['a:complete', 'b:running', 'c:dismissed', 'd:waiting', 'e:running'], 'a live job replaces its history row and a new one is added once');
  assert.deepEqual(open.counts, { open: 3, all: 5, dispatching: 0, running: 2, waiting: 1, complete: 1, dismissed: 1 });
  assert.deepEqual(ids(open.list), ['d', 'e', 'b'], 'Open puts what waits on the owner first, then newest');
  assert.deepEqual(ids(runsList(history, jobs, { state: 'all', order: 'oldest' }).list), ['a', 'd', 'b', 'c', 'e']);
  assert.deepEqual(ids(runsList(history, jobs, { state: 'all', filters: { providers: ['claudeAgent'] }, query: '' }).list), ['e'], 'the provider filter applies to runs');
  assert.deepEqual(ids(runsList(null, jobs).list), ['d', 'e', 'b'], 'before history loads, the live jobs are listed');
});
test('run filters combine categories, support tag AND/OR, and preserve missing metadata', async () => {
  const { matchesRunFilters } = await import('../web/lib/format.js');
  assert.equal(typeof matchesRunFilters, 'function', 'one shared matcher owns queue and run filtering');
  const row = { projectId: 'p', key: 'APP-1', title: 'Fix uploads', labels: ['bug', 'web'], difficulty: 'med', priority: 'high' };
  assert.equal(matchesRunFilters(row), true);
  assert.equal(matchesRunFilters(row, { projects: ['q', 'p'], tags: ['web', 'absent'], tagMode: 'or', difficulties: ['med'], priorities: ['high'] }, ' UPLOADS '), true);
  assert.equal(matchesRunFilters(row, { tags: ['web', 'absent'], tagMode: 'and' }), false);
  assert.equal(matchesRunFilters(row, { tags: ['web', 'bug'], tagMode: 'and' }), true);
  for (const filters of [{ projects: ['q'] }, { difficulties: ['low'] }, { priorities: ['urgent'] }, { tags: ['absent'] }]) assert.equal(matchesRunFilters(row, filters), false);
  assert.equal(matchesRunFilters(row, {}, 'app-1'), true);
  assert.equal(matchesRunFilters(row, { tagsNot: ['bug'] }), false, 'an excluded tag hides the row');
  assert.equal(matchesRunFilters(row, { tagsNot: ['absent'] }), true, 'excluding a tag the row lacks keeps it');
  assert.equal(matchesRunFilters(row, { tags: ['web'], tagsNot: ['bug'] }), false, 'exclusion wins over an include match');
  assert.equal(matchesRunFilters({ key: 'APP-2' }, { tagsNot: ['bug'] }), true, 'rows without labels stay visible');
  assert.equal(matchesRunFilters(row, {}, 'other'), false);
  assert.equal(matchesRunFilters({ label: 'APP-1' }, {}, 'app-1'), true);
  assert.equal(matchesRunFilters({}), true);
  const reported = { ...row, sources: [{ threadId: 'first' }, { threadId: 'second' }] };
  assert.equal(matchesRunFilters(reported, { sessions: ['second', 'other'], tags: ['bug'] }), true, 'any reported source can match, combined with metadata');
  assert.equal(matchesRunFilters(reported, { sessions: ['other'] }), false);
  assert.equal(matchesRunFilters({}, { sessions: ['first'] }), false, 'unknown provenance cannot match a chosen source');
  for (const filters of [{ tags: ['bug'] }, { difficulties: ['med'] }, { priorities: ['high'] }]) assert.equal(matchesRunFilters({}, filters), false, 'unknown is not a known value');
});
test('web thread links use the authenticated desktop-link resolver and encode opaque IDs', async () => {
  const { threadLink } = await import('../web/lib/format.js');
  assert.equal(threadLink({ threadId: 'mcp:thread/with %' }), '/api/threads/mcp%3Athread%2Fwith%20%25/open');
  assert.equal(threadLink({}), '');
});
test('bulk session dismissal reconciles partial success and does not retry failed writes', async () => {
  const original = globalThis.fetch, writes: string[] = [];
  let loads = 0;
  globalThis.fetch = async (url: any, init?: RequestInit) => {
    if (init?.method === 'POST') {
      writes.push(String(url));
      return url.includes('/two/') ? Response.json({ message: 'Removal failed' }, { status: 409 }) : Response.json({ ok: true });
    }
    loads++;
    return Response.json(fixture());
  };
  try {
    await store.actions.dismissSessionTicket(['one', 'one', 'two', 'three']);
    assert.deepEqual(writes, ['/api/session-tickets/one/dismiss', '/api/session-tickets/two/dismiss']);
    assert.equal(loads, 1, 'confirmed removals are reconciled even when a later removal fails');
    assert.equal(store.busy.value, false);
    assert.match(store.notice.value?.text ?? '', /Removal failed/);
  } finally { globalThis.fetch = original; }
});
test('launch links select exactly one named ticket and never submit during routing', async () => {
  const { match } = await import('../web/lib/router.js');
  assert.deepEqual(match('/start?ticket=app-123'), { page: '/start', param: 'APP-123', path: '/start' });
  for (const query of ['', '?ticket=', '?ticket=bad', '?ticket=APP-1&ticket=APP-2', '?ticket=%3Cscript%3E', '?ticket=APP-1?extra'])
    assert.deepEqual(match('/start' + query), { page: '/start', param: '', path: '/start' });
  assert.equal(match('/start?ticket=APP-1&chain=all&allowMissingReadyLabel=true').param, 'APP-1');
  assert.equal(match('/runs?state=open').page, '/runs');
  assert.equal(match('/queue?origin=sessions').page, '/queue');
});

test('addresses of pages that moved into Queue, Sources and Settings land on their new place and keep the rest of their query', async () => {
  const { moved, match, NAV, TABS } = await import('../web/lib/router.js');
  assert.equal(moved('/session-tickets'), '/queue?origin=sessions');
  assert.equal(moved('/session-tickets?ticket=APP-1'), '/queue?origin=sessions&ticket=APP-1');
  assert.equal(moved('/runs?state=next'), '/queue');
  assert.equal(moved('/runs?state=next&ticket=APP-1'), '/queue?ticket=APP-1');
  assert.equal(moved('/runs?state=epics'), '/queue?view=epics');
  assert.equal(moved('/triage'), '/sources');
  assert.equal(moved('/upstream'), '/sources?view=upstream');
  assert.equal(moved('/triage?ticket=APP-1'), '/sources?ticket=APP-1');
  assert.equal(moved('/projects'), '/settings/projects');
  assert.equal(moved('/models'), '/settings/models');
  assert.equal(moved('/capacity'), '/settings/limits');
  assert.deepEqual(match('/settings'), { page: '/settings', param: 'projects', path: '/settings' });
  assert.deepEqual(match('/settings/limits'), { page: '/settings', param: 'limits', path: '/settings/limits' });
  assert.equal(match('/settings/unknown').page, '/', 'an unknown tab is not a page');
  for (const kept of ['/runs', '/runs?state=waiting', '/runs/abc', '/queue?view=epics', '/sources?view=discovery', '/', '/start?ticket=APP-1']) assert.equal(moved(kept), kept, `${kept} did not move`);
  // No navigation entry points at a page that no longer exists: each one resolves to itself.
  for (const [path] of [...NAV.flatMap(([, pages]: [string, string[][]]) => pages), ...TABS]) assert.equal(match(moved(path)).page, path, `${path} is a page`);
});

test('launch pairing preserves the ticket query without dispatching', async () => {
  const destination = '/start?ticket=APP-123';
  const originalFetch = globalThis.fetch;
  const writes: string[] = [];
  let replaced = '';
  Object.defineProperty(globalThis, 'location', { value: { pathname: '/start', search: '?ticket=APP-123', hash: '#pair=example' }, configurable: true });
  Object.defineProperty(globalThis, 'history', { value: { replaceState: (_a: unknown, _b: string, path: string) => { replaced = path; } }, configurable: true });
  saved.clear();
  store.operations.value = [];
  globalThis.fetch = async (url: any, init?: RequestInit) => {
    if (init?.method === 'POST') writes.push(url);
    if (url === '/api/session') return Response.json({ ok: true });
    return Response.json(fixture());
  };
  try {
    await store.connect('example');
    assert.equal(replaced, destination, 'pairing must retain the launch ticket');
    assert.deepEqual(writes, ['/api/session'], 'authentication cannot submit a run');
  } finally {
    globalThis.fetch = originalFetch;
    Reflect.deleteProperty(globalThis, 'location');
    Reflect.deleteProperty(globalThis, 'history');
  }
});

test('launch repeated submissions retain one request through an uncertain response', async () => {
  store.applyState(fixture(), true);
  store.operations.value = [];
  const calls: any[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = async (url: any, init?: RequestInit) => {
    if (String(url).startsWith('/api/operations/')) return Response.json({ id: String(url).split('/').at(-1), state: 'uncertain' });
    if (url !== '/api/dispatch') return Response.json(fixture());
    calls.push(JSON.parse(init!.body as string));
    await held;
    throw new Error('response lost');
  };
  try {
    store.startRun({ ticket: 'APP-123', model: 'auto', overrideLimits: true });
    assert.equal(store.startRun({ ticket: ' app-123 ', model: 'auto', overrideLimits: true }), null, 'a second named submission is rejected at the shared dispatch boundary');
  } finally { release(); }
  await untilChecked(() => store.operations.value.every((op: any) => op.state === 'uncertain'));
  assert.equal(store.startRun({ ticket: 'APP-123', model: 'auto', overrideLimits: true }), null);
  assert.equal(calls.length, 1);
  store.operations.value = [];
  saved.clear();
});

async function untilChecked(predicate: () => boolean) {
  for (let n = 0; n < 100 && !predicate(); n++) await turn();
  assert.ok(predicate(), 'dispatch state settled');
}

test('named requests capture the ticket-key revision and recovery never relabels old requests', async () => {
  const originalFetch = globalThis.fetch;
  const state = { ...fixture(), status: { jobs: [], ticketKeyRevision: 'restored-keys' } };
  const writes: any[] = [];
  globalThis.fetch = async (url: any, init?: RequestInit) => {
    if (url !== '/api/dispatch') return Response.json(state);
    const input = JSON.parse(init!.body as string);
    writes.push(input);
    return Response.json({ id: (init!.headers as any)['Idempotency-Key'], input, state: 'done', result: { data: { reason: 'ticket-keys-changed', notLaunched: true } } });
  };
  try {
    store.operations.value = []; saved.clear();
    store.applyState(state, true);
    store.startRun({ ticket: 'APP-1', model: 'auto', overrideLimits: true });
    await untilChecked(() => writes.length === 1 && store.operations.value.every((op: any) => op.state === 'done'));
    assert.equal(writes[0].ticketKeyRevision, 'restored-keys');
    saved.set('factoryOperations', JSON.stringify([{ id: 'old-request', input: { ticket: 'APP-2', model: 'auto', overrideLimits: true }, state: 'queued' }]));
    store.operations.value = [];
    await store.restoreOperation();
    assert.equal(writes.length, 2);
    assert.equal(writes[1].ticketKeyRevision, undefined, 'recovered requests retain their original identity context');
    store.operations.value = [{ id: 'old-chain', input: { ticket: 'APP-3', model: 'auto', overrideLimits: true }, state: 'done', result: { data: { reason: 'blocked-ticket-plan-required' } } }];
    store.showBlockedChoice('old-chain');
    store.runChain('all');
    await untilChecked(() => writes.length === 3 && store.operations.value.every((op: any) => op.state === 'done'));
    assert.equal(writes[2].ticketKeyRevision, undefined, 'answering an old chain prompt cannot adopt the new mapping');
  } finally {
    globalThis.fetch = originalFetch;
    store.operations.value = []; saved.clear();
    store.applyState(fixture(), true);
  }
});

test('manual submissions queue behind a deferred check with captured inputs and keep draining after refusal', async () => {
  store.applyState(fixture(), true);
  const calls: any[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = async (url: any, init?: RequestInit) => {
    if (url !== '/api/dispatch') return Response.json(fixture());
    const input = JSON.parse(init!.body as string);
    const id = (init!.headers as any)['Idempotency-Key'];
    calls.push({ id, input });
    if (input.ticket === 'APP-1') await held;
    return Response.json({ id, input, state: 'done', result: { data: { reason: input.ticket === 'APP-1' ? 'quota-exhausted' : 'dispatched', ticket: input.ticket } } });
  };
  const first = store.startRun({ ticket: 'APP-1', model: 'sol', overrideLimits: false });
  const second = { ticket: 'APP-2', model: 'opus', overrideLimits: true };
  store.startRun(second);
  store.startRun({ ticket: 'APP-3', model: 'auto', overrideLimits: false });
  second.ticket = 'APP-99'; second.model = 'changed'; second.overrideLimits = false;
  try {
    const rows = store.operations?.value ?? [store.operation.value];
    assert.deepEqual(rows.map((op: any) => op.input.ticket), ['APP-1', 'APP-2', 'APP-3'], 'later submissions must be accepted while A is checking');
    assert.deepEqual(rows.map((op: any) => op.state), ['running', 'queued', 'queued']);
    assert.equal(calls.length, 1, 'only one check may be in flight');
  } finally { release(); await first; }
  await untilChecked(() => calls.length === 3 && store.operations.value.every((op: any) => op.state === 'done'));
  assert.deepEqual(calls.map(c => c.input), [
    { ticket: 'APP-1', model: 'sol', overrideLimits: false },
    { ticket: 'APP-2', model: 'opus', overrideLimits: true },
    { ticket: 'APP-3', model: 'auto', overrideLimits: false },
  ]);
  assert.equal(new Set(calls.map(c => c.id)).size, 3);
  assert.deepEqual(store.operations.value.map((op: any) => op.input.ticket), ['APP-1'], 'the refusal stays visible while successful checks leave');
  store.operations.value = [];
});

test('config edits are immutable updates that mark the save bar dirty', () => {
  store.applyState(fixture(), true);
  assert.equal(store.dirty.value, false);
  store.set(['projects', '0', 'priorityLabels'], [['compatibility', 'security']]);
  assert.deepEqual(store.config.value.projects[0].priorityLabels, [['compatibility', 'security']]);
  assert.deepEqual(store.base.value.projects[0].priorityLabels, ['security', 'compatibility'], 'base copy is untouched');
  assert.equal(store.dirty.value, true);
  store.set(['projects', '0', 'priorityLabels'], []);
  assert.deepEqual(store.config.value.projects[0].priorityLabels, []);
});

test('numeric inputs keep zero as a number', () => {
  store.applyState(fixture(), true);
  store.set(['concurrency', 'claude'], coerce('integer', { value: '0' }));
  assert.equal(store.config.value.concurrency.claude, 0);
  assert.equal(store.config.value.concurrency.codex, 1);
  assert.equal(coerce('boolean', { checked: true }), true);
  assert.equal(coerce('text', { value: ' a ' }), ' a ');
});

test('API recovers a transient empty proxy response on reads without resending writes', async () => {
  let calls = 0;
  globalThis.fetch = async () => (++calls === 1 ? new Response('', { status: 502 }) : Response.json({ state: 'done' }));
  assert.deepEqual(await api('/api/operations/saved-request'), { state: 'done' });
  assert.equal(calls, 2);

  calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('<html>Unavailable</html>', { status: 503 }); };
  await assert.rejects(api('/api/dispatch', { method: 'POST', body: '{}' }), { status: 503, message: /HTTP 503/ });
  assert.equal(calls, 1, 'a lost dispatch response must be reconciled using its saved ID, never resent by the API helper');

  calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('', { status: 502 }); };
  await assert.rejects(api('/api/state'), { status: 502, message: /HTTP 502/ });
  assert.equal(calls, 2, 'persistent gateway failures do not cause an unbounded retry loop');

  globalThis.fetch = async () => new Response('', { status: 401 });
  store.authenticated.value = true;
  await assert.rejects(api('/api/state'), { status: 401 });
  assert.equal(store.authenticated.value, false, 'empty auth responses still open sign-in');

  globalThis.fetch = async () => new Response('');
  await assert.rejects(api('/api/state'), /empty or invalid response/);
});

test('chain confirmation cancels safely and binds the answer to the original ticket', async () => {
  const started: unknown[] = [];
  globalThis.fetch = async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === '/api/dispatch') {
      started.push(JSON.parse(init!.body as string));
      return Response.json({ id: 'x', state: 'done', result: { data: { reason: 'dispatched' } } });
    }
    return Response.json(fixture());
  };
  store.applyState(fixture(), true);
  store.operations.value = [{ id: 'original', state: 'done', input: { ticket: 'APP-1', model: 'opus', overrideLimits: true }, result: { data: { reason: 'blocked-ticket-plan-required', tree: { tickets: [] } } } }];
  store.showBlockedChoice('original');
  assert.equal(store.blocked.value?.id, 'original');
  store.blocked.value = null; // Cancel
  await store.runChain('all');
  assert.equal(started.length, 0, 'Cancel cannot dispatch');
  store.showBlockedChoice('original');
  store.operations.value = [{ ...store.operations.value[0], id: 'different' }];
  await store.runChain('all');
  assert.equal(started.length, 0, 'stale confirmation cannot dispatch');
  store.operations.value = [{ ...store.operations.value[0], id: 'original' }];
  store.showBlockedChoice('original');
  await store.runChain('all');
  await untilChecked(() => started.length === 1 && store.operations.value.length === 0);
  assert.deepEqual(started, [{ ticket: 'APP-1', model: 'opus', overrideLimits: true, chain: 'all' }]);
  assert.equal(store.blocked.value, null);
  store.operations.value = [];
});

test('backdrop clicks close a dialog; clicks on its content do not', () => {
  const dialog = { getBoundingClientRect: () => ({ left: 100, right: 500, top: 100, bottom: 600 }) };
  assert.equal(isBackdropClick({ target: dialog, clientX: 150, clientY: 150 }, dialog), false);
  assert.equal(isBackdropClick({ target: {}, clientX: 50, clientY: 50 }, dialog), false);
  assert.equal(isBackdropClick({ target: dialog, clientX: 50, clientY: 50 }, dialog), true);
});

test('Select placement uses the available viewport below or above and clamps narrow or zoomed views', () => {
  const trigger = { left: 100, top: 100, bottom: 140, width: 240 };
  assert.deepEqual(selectPosition(trigger, { width: 1280, height: 800 }, 500), { left: 100, top: 144, width: 240, height: 280 });
  assert.deepEqual(selectPosition(trigger, { width: 1280, height: 800 }, 500, Infinity), { left: 100, top: 144, width: 240, height: 500 });
  assert.deepEqual(selectPosition({ ...trigger, top: 740, bottom: 780 }, { width: 1280, height: 800 }, 500), { left: 100, top: 456, width: 240, height: 280 });
  assert.deepEqual(selectPosition({ left: 300, top: 150, bottom: 190, width: 400 }, { width: 390, height: 400 }, 500), { left: 8, top: 194, width: 374, height: 198 });
  // A narrow trigger's menu grows to its widest option, shifts left only to stay on screen, and never shrinks below the trigger.
  const narrow = { ...trigger, width: 150 };
  assert.deepEqual(selectPosition(narrow, { width: 1280, height: 800 }, 500, 280, 260), { left: 100, top: 144, width: 260, height: 280 });
  assert.deepEqual(selectPosition({ ...narrow, left: 1100 }, { width: 1280, height: 800 }, 500, 280, 400), { left: 872, top: 144, width: 400, height: 280 });
  assert.deepEqual(selectPosition(narrow, { width: 1280, height: 800 }, 500, 280, 90), { left: 100, top: 144, width: 150, height: 280 });
  assert.deepEqual(selectPosition(trigger, { width: 300, height: 200, offsetLeft: 50, offsetTop: 80 }, 40), { left: 100, top: 144, width: 240, height: 40 });
});

test('confirmation defers the original action, cancels safely, and accepts only once', () => {
  const calls: string[] = [];
  const options = { title: 'Cancel the chain to APP-1?', message: 'Running tickets finish.', label: 'Cancel chain' };
  confirmAction(options, () => calls.push('original'));
  assert.equal(confirmation.value.title, options.title);
  assert.equal(calls.length, 0, 'opening a confirmation cannot perform the action');
  finishConfirmation();
  finishConfirmation(true);
  assert.equal(calls.length, 0, 'dismissal cannot leave a pending action');
  confirmAction(options, () => calls.push('original'));
  confirmAction(options, () => calls.push('replacement'));
  finishConfirmation(true);
  finishConfirmation(true);
  assert.deepEqual(calls, ['original'], 'repeated clicks cannot replace or repeat the action');
  assert.equal(confirmation.value, null);
});

test('reordering models keeps the list intact and selects the moved model', () => {
  assert.deepEqual(moveItem([1, 2, 3, 4], 0, 2), [2, 3, 1, 4]);
  assert.deepEqual(moveItem([1, 2, 3, 4], 3, 1), [1, 4, 2, 3]);
  assert.deepEqual(moveItem([1, 2], 1, 5), [1, 2], 'out-of-range moves are ignored');
  store.applyState({ ...fixture(), config: { ...fixture().config, models: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } }, true);
  store.actions.moveModel(2, 0);
  assert.deepEqual(store.config.value.models.map((m: any) => m.id), ['c', 'a', 'b']);
  assert.equal(store.selectedModel.value, 0);
  assert.equal(store.dirty.value, true);
});

test('relative times accept ISO strings and millisecond numbers alike', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(until(now + 28 * 60_000, now), 'in 28 min');
  assert.equal(until(new Date(now + 3600_000).toISOString(), now), 'in 1 h');
  assert.equal(until(now - 1, now), 'now');
  assert.equal(ago(now - 90_000, now), '1 min ago');
  assert.equal(ago(now - (3600 + 52 * 60) * 1000, now, true), '1h 52m ago');
  assert.equal(ago(new Date(now - 90_000).toISOString(), now, true), '1m ago');
  assert.equal(ago(now + 1000, now, true), '0s ago');
});

test('the deck explains the last check in one sentence', () => {
  assert.equal(decisionSentence(null), 'No check has run yet.');
  assert.equal(decisionSentence({ reason: 'disabled', eligible: 168 }), '', 'the title already says paused');
  assert.equal(decisionSentence({ reason: 'dispatched', ticket: 'APP-1', model: 'claude-opus-5-5' }), 'Started APP-1 on claude-opus-5-5.');
  assert.equal(decisionSentence({ reason: 'dispatched', repair: { workflow: 'ci.yml', runId: 812 }, model: 'claude-opus-5-5' }), 'Started a repair of ci.yml run 812 on claude-opus-5-5.');
  assert.equal(
    decisionSentence({ reason: 'no-eligible-ticket', eligible: 0, streams: [{ provider: 'Claude', reason: 'waiting-for-idle' }, { provider: 'Codex', reason: 'provider-disabled' }] }),
    'Nothing eligible to start.',
  );
});

test('server pushes replace status but keep local config edits until saved', () => {
  store.applyState(fixture(), true);
  store.set(['concurrency', 'claude'], 3);
  store.applyState({ ...fixture(), status: { jobs: [{ id: 'j1', state: 'running' }], journal: [{ id: 1 }] } });
  assert.equal(store.config.value.concurrency.claude, 3, 'local edit survives a push');
  assert.equal(store.jobs.value.length, 1);
  assert.equal(store.journal.value.length, 1);
  assert.equal(store.dirty.value, true);
  store.applyState(fixture(), true);
  assert.equal(store.dirty.value, false);
});

test('a jobs delta preserves other section identities and converges with a full snapshot', async () => {
  const { effect } = await import('../web/lib/h.js');
  const initial = { ...fixture(), status: { jobs: [], plans: [{ id: 'plan' }], journal: [{ id: 1 }] } };
  store.applyState(initial, true);
  const before = store.status.value;
  let reads = 0;
  const dispose = effect(() => { void store.statusSection('plans').value; reads++; });
  try {
    const jobs = [{ id: 'job', state: 'running' }];
    store.applyState({ delta: true, status: { jobs } });
    assert.equal(store.jobs.value, jobs);
    for (const key of Object.keys(before).filter(key => key !== 'jobs')) assert.equal(store.status.value[key], before[key]);
    assert.equal(reads, 1);
    const journal = [{ id: 2 }];
    store.applyState({ delta: true, status: { journal } });
    const after = store.status.value;
    store.applyState({ ...initial, status: { ...initial.status, jobs, journal } });
    assert.deepEqual(store.status.value, after);
  } finally { dispose(); store.applyState(fixture(), true); }
});

test('a project added from the catalogs starts with its path, prefix, and columns filled in', () => {
  store.applyState(fixture(), true);
  store.sources.value = {
    t3: [{ id: 't3-1', title: 'widgets', workspaceRoot: '/Users/me/git/example/widgets' }],
    tracker: { name: 'Kanvil', projects: [{ id: 'k1', workspaceId: 'other', name: 'Widgets', slug: 'WID', githubRepo: null }], columns: { k1: [{ slug: 'backlog', name: 'Backlog', isFinal: false }, { slug: 'todo', name: 'To do', isFinal: false }, { slug: 'done', name: 'Done', isFinal: true }, { slug: 'cancelled', name: "Won't do", isFinal: true }] }, labels: [] },
  };
  store.actions.addProject(store.sources.value.t3[0], store.sources.value.tracker.projects[0]);
  const added = store.config.value.projects.at(-1);
  assert.deepEqual(
    { ...added, upstreams: undefined },
    { name: 'widgets', enabled: false, key: 'WID', trackerProjectId: 'k1', trackerWorkspaceId: 'other', runtimeProjectId: 't3-1', repoPath: '/Users/me/git/example/widgets', githubRepo: 'example/widgets', baseBranch: 'main', readyStatuses: ['todo'], doneStatuses: ['done', 'cancelled'], priorityLabels: [], upstreams: undefined },
  );
  assert.equal(store.selectedProject.value, 1);
  store.actions.linkTracker(0, 'k1');
  assert.equal(store.config.value.projects[0].trackerWorkspaceId, 'other', 'relinking saves the selected project workspace');
  assert.deepEqual(store.config.value.projects[0].readyStatuses, ['todo'], 'relinking resets the columns to the new project');
  store.actions.addUpstream(0, { name: 'T3', repo: 'pingdotgg/t3code', firstBase: 'v1', prereleases: false });
  store.actions.setUpstream(0, 0, { name: 'T3 Code', repo: 'pingdotgg/t3code', firstBase: 'v1', prereleases: true });
  assert.equal(store.config.value.projects[0].upstreams[0].name, 'T3 Code');
  store.actions.removeUpstream(0, 0);
  assert.deepEqual(store.config.value.projects[0].upstreams, []);
});

test('chain answers remain bound to older rows after later checks finish', async () => {
  store.operations.value = []; store.blocked.value = null;
  store.applyState(fixture(), true);
  const calls: any[] = [];
  globalThis.fetch = async (url: any, init?: RequestInit) => {
    if (url !== '/api/dispatch') return Response.json(fixture());
    const input = JSON.parse(init!.body as string), id = (init!.headers as any)['Idempotency-Key'];
    calls.push(input);
    const reason = input.chain ? 'dispatched' : input.ticket === 'APP-1' ? 'blocked-ticket-plan-required' : input.ticket === 'APP-2' ? 'blocked-ticket-plan-required' : 'quota-exhausted';
    return Response.json({ id, input, state: 'done', result: { data: { reason, ticket: input.ticket, tree: { tickets: [] } } } });
  };
  const a = store.startRun({ ticket: 'APP-1', model: 'sol', overrideLimits: false });
  const b = store.startRun({ ticket: 'APP-2', model: 'opus', overrideLimits: true });
  store.startRun({ ticket: 'APP-3', model: 'auto', overrideLimits: true });
  await untilChecked(() => calls.length === 3 && store.operations.value.at(-1).state === 'done');
  assert.equal(store.blocked.value.id, a);
  store.blocked.value = null; // Cancel leaves the row available to review later.
  store.showBlockedChoice(b);
  assert.equal(store.blocked.value.id, b);
  store.runChain('all'); store.runChain('first');
  store.showBlockedChoice(a);
  store.runChain('all'); store.runChain('all');
  await untilChecked(() => calls.length === 5 && store.operations.value.at(-1).state === 'done');
  assert.deepEqual(calls.slice(3), [
    { ticket: 'APP-2', model: 'opus', overrideLimits: true, chain: 'all' },
    { ticket: 'APP-1', model: 'sol', overrideLimits: false, chain: 'all' },
  ]);
  assert.deepEqual(store.operations.value.map((op: any) => op.input.ticket), ['APP-3'], 'answered prompts are replaced by their check, which leaves on success');
  store.showBlockedChoice(a);
  assert.equal(store.blocked.value, null, 'an answered row cannot be submitted twice');
  store.operations.value = [];
});

test('recovery migrates one saved operation and restores queued order without resending accepted or uncertain writes', async () => {
  store.operations.value = []; saved.clear();
  const input = { ticket: 'APP-1', model: 'sol', overrideLimits: false };
  saved.set('factoryOperation', JSON.stringify({ id: 'legacy', input, state: 'running' }));
  const writes: any[] = [], reads: string[] = [];
  globalThis.fetch = async (url: any, init?: RequestInit) => {
    if (url.startsWith('/api/state')) return Response.json(fixture());
    if (url === '/api/dispatch') {
      const id = (init!.headers as any)['Idempotency-Key'], input = JSON.parse(init!.body as string);
      writes.push({ id, input });
      return Response.json({ id, input, state: 'done', result: { data: { reason: 'dispatched' } } });
    }
    reads.push(url);
    return Response.json({ id: url.split('/').at(-1), input, state: 'done', result: { data: { reason: 'dispatched' } } });
  };
  store.applyState(fixture(), true);
  await store.restoreOperation();
  assert.deepEqual(reads, ['/api/operations/legacy']);
  assert.equal(writes.length, 0);
  assert.equal(saved.has('factoryOperation'), false);
  assert.deepEqual(JSON.parse(saved.get('factoryOperations')!), []);

  saved.set('factoryOperations', JSON.stringify([
    { id: 'uncertain', input, state: 'uncertain' },
    { id: 'accepted', input, state: 'running' },
    { id: 'b', input: { ...input, ticket: 'APP-2' }, state: 'queued' },
    { id: 'c', input: { ...input, ticket: 'APP-3', model: 'auto' }, state: 'queued' },
  ]));
  saved.set('factoryOperation', '{corrupt legacy value');
  // A fresh module is a fresh page. It must use only the persisted identities and captured inputs.
  const path = '../web/lib/store.js?reloaded-queue';
  const restored = await import(path);
  restored.applyState(fixture(), true);
  await restored.restoreOperation();
  assert.deepEqual(reads, ['/api/operations/legacy', '/api/operations/accepted']);
  assert.deepEqual(writes.map(w => [w.id, w.input.ticket]), [['b', 'APP-2'], ['c', 'APP-3']]);
  assert.deepEqual(restored.operations.value.map((op: any) => [op.id, op.state]), [['uncertain', 'uncertain']]);
  store.operations.value = []; saved.clear();
});

test('lost POST responses are reconciled by ID and a missing request retries only explicitly with that ID', async () => {
  store.operations.value = []; store.blocked.value = null;
  store.applyState(fixture(), true);
  const posts: any[] = [];
  let first = true;
  globalThis.fetch = async (url: any, init?: RequestInit) => {
    if (url.startsWith('/api/state')) return Response.json(fixture());
    if (url === '/api/dispatch') {
      const id = (init!.headers as any)['Idempotency-Key'], input = JSON.parse(init!.body as string);
      posts.push({ id, input });
      if (first) { first = false; throw new Error('lost response'); }
      return Response.json({ id, input, state: 'done', result: { data: { reason: 'dispatched' } } });
    }
    return Response.json({ message: 'Not found' }, { status: 404 });
  };
  const a = store.startRun({ ticket: 'APP-1', model: 'sol', overrideLimits: true });
  store.startRun({ ticket: 'APP-2', model: 'auto', overrideLimits: false });
  await untilChecked(() => posts.length === 2 && store.operations.value.every((op: any) => op.state === 'uncertain'));
  assert.equal(store.operations.value[0].state, 'uncertain');
  assert.equal(posts.filter(p => p.id === a).length, 1, 'no automatic resend');
  store.retryRequest(a); store.retryRequest(a);
  await untilChecked(() => posts.length === 3 && store.operations.value.length === 0);
  assert.deepEqual(posts.map(p => p.input.ticket), ['APP-1', 'APP-2', 'APP-1']);
  assert.equal(posts[2].id, a);
  store.operations.value = []; saved.clear();
});

test('an accepted request keeps the next check queued until polling settles its own ID', async () => {
  store.operations.value = []; store.applyState(fixture(), true);
  const posts: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let polling = false;
  globalThis.fetch = async (url: any, init?: RequestInit) => {
    if (url.startsWith('/api/state')) return Response.json(fixture());
    if (url === '/api/dispatch') {
      const input = JSON.parse(init!.body as string), id = (init!.headers as any)['Idempotency-Key'];
      posts.push(input.ticket);
      return Response.json({ id, input, state: input.ticket === 'APP-1' ? 'running' : 'done', result: { data: { reason: 'dispatched' } } });
    }
    polling = true; await held;
    return Response.json({ id: url.split('/').at(-1), state: 'done', result: { data: { reason: 'dispatched' } } });
  };
  store.startRun({ ticket: 'APP-1', model: 'sol', overrideLimits: true });
  store.startRun({ ticket: 'APP-2', model: 'auto', overrideLimits: false });
  try {
    await untilChecked(() => polling);
    assert.deepEqual(posts, ['APP-1'], 'HTTP acceptance alone cannot advance the queue');
    assert.deepEqual(store.operations.value.map((op: any) => op.state), ['running', 'queued']);
  } finally { release(); }
  await untilChecked(() => posts.length === 2 && store.operations.value.length === 0);
  store.operations.value = []; saved.clear();
});


test('confirmed launches leave the manual queue and saved successes are retired without replay', async () => {
  store.operations.value = []; saved.clear(); store.applyState(fixture(), true);
  let posts = 0;
  globalThis.fetch = async (url: any, init?: RequestInit) => {
    if (url !== '/api/dispatch') return Response.json(fixture());
    posts++;
    const id = (init!.headers as any)['Idempotency-Key'], input = JSON.parse(init!.body as string);
    return Response.json({ id, input, state: 'done', result: { data: { reason: input.chain ? 'plan-started' : 'dispatched' } } });
  };
  const input = { ticket: 'APP-1', model: 'sol', overrideLimits: true };
  const a = store.startRun(input);
  const b = store.startRun({ ...input, ticket: 'APP-2', chain: 'all' });
  await untilChecked(() => posts === 2 && store.operations.value.every((op: any) => op.state === 'done'));
  assert.deepEqual(store.operations.value, [], 'confirmed runs and chains must leave the visible queue');
  assert.deepEqual(JSON.parse(saved.get('factoryOperations')!), [], 'successful rows must leave persisted state');
  assert.notEqual(a, b);

  const row = (id: string, state: string, reason: string) => ({ id, input, state, result: { data: { reason } } });
  const retained = [row('refused', 'done', 'quota-exhausted'), row('error', 'error', 'dispatched'), row('uncertain', 'uncertain', 'dispatched'), row('ready', 'done', 'blocked-ticket-plan-required'), row('blocked', 'done', 'blocked-ticket-plan-required')];
  saved.set('factoryOperations', JSON.stringify([row('started', 'done', 'dispatched'), ...retained, { ...row('answered', 'done', 'blocked-ticket-plan-required'), choiceHandled: true }, row('plan', 'done', 'plan-started')]));
  await store.restoreOperation();
  assert.deepEqual(store.operations.value, retained, 'recovery retires only confirmed successes');
  assert.deepEqual(JSON.parse(saved.get('factoryOperations')!), retained);
  saved.delete('factoryOperations');
  saved.set('factoryOperation', JSON.stringify(row('legacy', 'done', 'dispatched')));
  await store.restoreOperation();
  assert.deepEqual(store.operations.value, [], 'legacy successful rows must also be retired');
  assert.equal(saved.has('factoryOperation'), false);
  assert.equal(posts, 2, 'retired rows must never be replayed');
  store.operations.value = []; saved.clear();
});

test('upstream requests use the shared queue and retain duplicate protection for uncertain reviews', async () => {
  store.operations.value = []; saved.clear();
  store.authenticated.value = false;
  const input = { upstream: 'up/stable', model: 'auto', overrideLimits: true };
  const id = store.startRun(input);
  assert.ok(id);
  assert.equal(store.startRun({ ...input, upstream: 'UP/STABLE' }), null);
  assert.equal(store.pendingReview('up/stable'), true);
  assert.equal(store.pendingReview('up/other'), false);
  store.operations.value = store.operations.value.map((op: any) => ({ ...op, state: 'uncertain' }));
  assert.equal(store.startRun(input), null, 'uncertain reviews cannot be resent');
  saved.set('factoryOperations', JSON.stringify(store.operations.value));
  await store.restoreOperation();
  assert.equal(store.operations.value[0].state, 'uncertain', 'reload never replays an uncertain review');
  assert.equal(store.operations.value[0].input.upstream, 'up/stable', 'reload preserves the upstream target');
  assert.equal(store.pendingReview('up/stable'), true);
  store.operations.value = []; saved.clear();
});


test('cleanup queues distinct rows and chunks bulk removals through the existing serial operation drain', async () => {
  store.operations.value = []; store.applyState(fixture(), true);
  const oldFetch = globalThis.fetch, calls: any[] = []; let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = async (url: any, init?: RequestInit) => {
    if (url !== '/api/cleanup/actions') return Response.json(fixture());
    const input = JSON.parse(init!.body as string), id = (init!.headers as any)['Idempotency-Key']; calls.push(input);
    if (calls.length === 1) await held;
    return Response.json({ id, state: 'done', result: { data: { state: 'confirmed', outcomes: input.targets.map((t: any) => ({ path: t.path, state: 'confirmed', message: 'removed' })) } } });
  };
  try {
    const targets = Array.from({ length: 45 }, (_, n) => ({ projectId: 'p', path: `/worktrees/${n}` }));
    store.startCleanup({ type: 'remove', targets, reason: 'Remove completed worktrees' });
    assert.equal(store.operations.value.length, 45, 'one request per worktree, in order'); assert.ok(store.operations.value.every((op: any) => op.input.targets.length === 1));
    assert.ok(store.startCleanup({ type: 'remove', targets: [{ projectId: 'p', path: '/worktrees/next' }], reason: 'Another finished row' }), 'another row remains usable during a removal');
    assert.equal(store.startCleanup({ type: 'remove', targets: [targets[0]], reason: 'Duplicate click' }), null);
    assert.equal(calls.length, 1, 'only the first batch is in flight');
    release(); await untilChecked(() => calls.length === 46 && store.operations.value.every((op: any) => op.state === 'done'));
    assert.deepEqual(calls.map(i => i.targets[0].path).slice(0, 3), ['/worktrees/0', '/worktrees/1', '/worktrees/2'], 'rows are deleted in order');
  } finally { release(); await untilChecked(() => store.operations.value.every((op: any) => op.state === 'done')); globalThis.fetch = oldFetch; store.operations.value = []; }
});


test('cleanup results report verified removals and override stale Ready inventory', async () => {
  const { cleanupOperationState, cleanupResultSummary, projectCleanupResults } = await import('../web/lib/format.js');
  const path = '/worktrees/failed', target = { projectId: 'p', path };
  const before = '2026-01-01T00:00:00.000Z', after = '2026-01-01T00:01:00.000Z';
  const failed = { id: 'failed', input: { targets: [target] }, completedAt: after, result: { code: 0, data: { state: 'failed', outcomes: [{ path, state: 'failed', message: 'Workspace HEAD is not verified merged into the remote release branch' }] } } };
  assert.equal(cleanupOperationState(failed.result), 'failed', 'exit code zero does not mean the folder was removed');
  const inventory = { checkedAt: before, items: [{ ...target, present: true, state: 'pending', next: { group: 'ready' } }], groups: { ready: 1, attention: 0 } };
  const projected = projectCleanupResults(inventory, [failed]);
  assert.equal(projected.items[0].next.group, 'attention');
  assert.equal(projected.groups.ready, 0);
  assert.equal(projected.staleResults, true, 'group totals cannot be treated as fresh during reconciliation');
  assert.equal(projectCleanupResults(inventory, [failed]).items[0].next.group, 'attention', 'a stale refresh cannot resurrect the row');
  const operations = [failed, ...[true, false, undefined].map((physicalRemoval, n) => ({ id: String(n), input: { targets: [{ projectId: 'p', path: `/worktrees/${n}` }] }, result: { data: { outcomes: [{ path: `/worktrees/${n}`, state: 'confirmed', physicalRemoval }] } } }))];
  assert.deepEqual(cleanupResultSummary(operations), { total: 4, processed: 4, removed: 1, absent: 1, failed: 1, pending: 0, uncertain: 1, cancelled: 0 });
  const caughtUp = { ...projected, resultsCheckedAt: after };
  assert.equal(projectCleanupResults(caughtUp, [failed]).staleResults, false);
});


test('launch feedback excludes cleanup operations without dropping their recovery state', () => {
  const cleanup = { id: 'cleanup', kind: 'cleanup', state: 'running', input: { type: 'remove' } };
  const ticket = { id: 'ticket', input: { ticket: 'FIX-1' } }, upstream = { id: 'upstream', input: { upstream: 'example/app' } };
  store.operations.value = [cleanup, ticket, upstream];
  try {
    assert.deepEqual(store.launchOperations.value.map((op: any) => op.id), ['ticket', 'upstream']);
    store.operations.value = [cleanup];
    assert.deepEqual(store.launchOperations.value, []);
    assert.equal(store.operations.value[0], cleanup);
  } finally { store.operations.value = []; }
});

test('a start refusal preserves earlier-work evidence for the ticket it named', async () => {
  const { ticketRefusal, evidenceLines, planLaunchBlock } = await import('../web/lib/format.js');
  const skipped = [{ key: 'APP-7', reason: 'Existing Git branch references this ticket', conflict: 'artifacts', evidence: { threads: ['t1'], refs: ['refs/heads/fix/APP-7-old', 'refs/remotes/origin/fix/APP-7-old'], openPR: true } }];
  const op = (input: object, extra: object[] = skipped) => ({ state: 'done', input, result: { data: { skipped: extra } } });
  assert.equal(ticketRefusal(op({ ticket: 'app-7' }))?.key, 'APP-7');
  assert.equal(ticketRefusal(op({ ticket: 'APP-8' })), undefined, 'another ticket\'s hold is not this one\'s');
  assert.equal(ticketRefusal(op({ ticket: 'APP-7', reconcile: true })), undefined, 'a refused investigation offers no second one');
  assert.equal(ticketRefusal(op({ ticket: 'APP-7' }, [{ key: 'APP-7', reason: 'Ticket was not found in its project' }])), undefined);
  assert.deepEqual(evidenceLines(skipped[0].evidence), [['Branch', 'fix/APP-7-old'], ['Pull request', 'open'], ['T3 threads', '1']], 'a branch and its remote copy are one line');
  assert.equal(planLaunchBlock({ note: 'Existing open PR references this ticket' })?.conflict, 'artifacts');
  assert.equal(planLaunchBlock({ note: 'Existing open PR references this ticket', done: true }), undefined);
  assert.equal(planLaunchBlock({ note: 'Waiting for a free Claude slot' }), undefined);
});

test('a row says why a ticket waits in a few words: a code as its words, a known sentence as its short form, any other as its first sentence', async () => {
  const { holdNote } = await import('../web/lib/format.js');
  assert.deepEqual([holdNote('quota-reserve'), holdNote('Waiting for a free Codex slot'), holdNote('The selected model has no allowance left. Choose another model or wait for its quota to reset.'), holdNote('Something new happened. More detail follows.'), holdNote(undefined)],
    ['quota reserve', 'no free Codex slot', 'no allowance left', 'Something new happened', undefined]);
});

test('closing a panel leaves it in one step, however many tickets were opened from inside it', async () => {
  const router = await import('../web/lib/router.js');
  const g = globalThis as any, saved = { history: g.history, location: g.location };
  const stack: { state: any; url: string }[] = [{ state: null, url: '/queue' }], went: number[] = [];
  let at = 0;
  g.location = { get href() { return `http://factory.test${stack[at].url}`; }, get pathname() { return stack[at].url.split('?')[0]; }, get search() { return stack[at].url.includes('?') ? `?${stack[at].url.split('?')[1]}` : ''; } };
  g.history = { get state() { return stack[at].state; }, pushState(state: any, _: string, url: string) { stack.splice(++at, Infinity, { state, url }); }, replaceState(state: any, _: string, url: string) { stack[at] = { state, url }; }, go(n: number) { went.push(n); at += n; }, back() { this.go(-1); } };
  try {
    router.openTicket('APP-1'); router.openTicket('APP-2'); router.openTicket('APP-3');
    assert.deepEqual(stack.map(entry => entry.url), ['/queue', '/queue?ticket=APP-1', '/queue?ticket=APP-2', '/queue?ticket=APP-3'], 'each linked ticket is its own history entry, so Back steps through them');
    router.closeTicket();
    assert.deepEqual([went, stack[at].url], [[-3], '/queue'], 'Close returns to the page the first ticket was opened from');
    // A ticket reached by its address has no page under it until a second opens over it.
    stack.splice(0, Infinity, { state: null, url: '/queue?view=epics&ticket=APP-1' }); at = 0; went.length = 0; router.ticketPanel.value = 'APP-1';
    router.openTicket('APP-2');
    assert.deepEqual(stack.map(entry => entry.url), ['/queue?view=epics', '/queue?view=epics&ticket=APP-1', '/queue?view=epics&ticket=APP-2']);
    router.closeTicket();
    assert.deepEqual([went, stack[at].url], [[-2], '/queue?view=epics'], 'Close leaves a panel that began at a linked ticket in one step too');
  } finally { router.ticketPanel.value = ''; g.history = saved.history; g.location = saved.location; }
});

test('a run archived while it waited is not counted or listed as needing the owner', async () => {
  const { runsList } = await import('../web/lib/format.js');
  const job = (id: string, extra: object) => ({ id, state: 'waiting', createdAt: '2026-01-01T00:00:00Z', ...extra });
  const archived = [job('old', { historyOnly: true })], live = [job('open', {})];
  const { counts, list } = runsList(archived, live, { state: 'waiting' });
  assert.deepEqual([counts.waiting, counts.open, counts.all, list.map((j: { id: string }) => j.id).join()], [1, 1, 2, 'open']);
});

test('tracker Markdown becomes elements, with HTML left as text and unsafe link targets left unlinked', async () => {
  const { markdown } = await import('../web/lib/markdown.js');
  // A vnode tree as tags around its text, so structure and escaping read in one string.
  const show = (node: any): string => Array.isArray(node) ? node.map(show).join('')
    : node == null || node === false ? '' : typeof node !== 'object' ? String(node)
    : `<${node.type}${node.props.href ? ` href=${node.props.href}` : ''}${node.props.checked ? ' checked' : ''}>${show(node.props.children)}</${node.type}>`;
  const render = (text: string) => show(markdown(text));
  assert.equal(render('## Outcome\nOne **bold `code`** and *em* in src/*.ts and web/*.js.\nSecond line.\n\n#### Deep'),
    '<h5>Outcome</h5><p>One <strong>bold <code>code</code></strong> and <em>em</em> in src/*.ts and web/*.js.\nSecond line.</p><h6>Deep</h6>');
  assert.equal(render('- one\n  - nested\n- [x] done\n\n2. two\n3. three'),
    '<ul><li>one<ul><li>nested</li></ul></li><li><input checked></input>done</li></ul><ol><li>two</li><li>three</li></ol>');
  assert.equal(render('```ts\nconst a = "<b>";\n# not a heading\n```\n> quoted\n\n---\n| Key | State |\n| --- | --- |\n| A-1 | *open* |'),
    '<pre><code>const a = "<b>";\n# not a heading</code></pre><blockquote><p>quoted</p></blockquote><hr></hr>'
    + '<div><table><thead><tr><th>Key</th><th>State</th></tr></thead><tbody><tr><td>A-1</td><td><em>open</em></td></tr></tbody></table></div>');
  assert.equal(render('````md\n```ts\nlet a;\n```\n````\nafter'), '<pre><code>```ts\nlet a;\n```</code></pre><p>after</p>');
  assert.equal(render('See [the PR](https://example.test/pr/1), https://example.test/a. Not [this](javascript:alert(1)) or [that](http://example.test).'),
    '<p>See <a href=https://example.test/pr/1>the PR</a>, <a href=https://example.test/a>https://example.test/a</a>. Not [this](javascript:alert(1)) or [that](http://example.test).</p>');
  assert.equal(render('<img src=x onerror="alert(1)">\n<script>alert(1)</script>'), '<p><img src=x onerror="alert(1)">\n<script>alert(1)</script></p>');
  // A details block is the one piece of HTML read: its summary and body are built as text, and other tags inside stay characters.
  assert.equal(render('Before\n<details>\n<summary>Background, **kept**</summary>\n\n## Problem\n<b>raw</b>\n</details>\nAfter'),
    '<p>Before</p><details><summary>Background, <strong>kept</strong></summary><h5>Problem</h5><p><b>raw</b></p></details><p>After</p>');
  assert.equal(render('<details>\nno summary, never closed'), '<details><summary>Details</summary><p>no summary, never closed</p></details>');
  // Nesting has a floor: tracker text thousands of levels deep still renders, the rest of it as one paragraph.
  assert.match(render('<details>\n'.repeat(5000) + 'the end'), /<details>\nthe end<\/p>/);
  assert.match(render('> '.repeat(5000) + 'quoted'), /quoted/);
});

test('run history loads once, then merges the changes since its cursor on each recent change', async () => {
  const originalFetch = globalThis.fetch, reads: string[] = [], arrivals: (() => void)[] = [], held = Promise.withResolvers<void>();
  const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`;
  const a = { id: 'a', state: 'complete', createdAt: at(1), completedAt: at(3) }, b = { id: 'b', state: 'running', createdAt: at(2) };
  const settledA = { ...a, state: 'dismissed', dismissedAt: at(4) }, c = { id: 'c', state: 'running', createdAt: at(5) }, d = { id: 'd', state: 'running', createdAt: at(6) };
  const deltas: (() => Promise<Response> | Response)[] = [
    () => Response.json({ jobs: [settledA, c], cursor: at(5) }),
    () => Response.json({ jobs: [], cursor: at(5) }),
    () => new Response('', { status: 500 }),
    async () => { await held.promise; return Response.json({ jobs: [d], cursor: at(6) }); },
  ];
  globalThis.fetch = async (url: any) => { reads.push(url); arrivals.splice(0).forEach(arrive => arrive()); return url === '/api/history' ? Response.json([b, a]) : deltas.shift()!(); };
  // Reads run one at a time, so a request arriving proves the read before it finished.
  const arrived = (n: number) => new Promise<void>(function check(resolve) { if (reads.length >= n) resolve(); else arrivals.push(() => check(resolve)); });
  const replaced = (before: unknown) => new Promise<void>(resolve => { const stop = store.history.subscribe((value: unknown) => { if (value !== before) { queueMicrotask(() => stop()); resolve(); } }); });
  const recent = () => store.applyState({ delta: true, status: { recent: [reads.length] } });
  try {
    store.history.value = null;
    await store.loadHistory();
    assert.deepEqual(store.history.value, [b, a]);
    let change = replaced(store.history.value);
    recent();
    await change;
    assert.deepEqual(store.history.value, [c, b, settledA], 'a changed row is replaced in place and a new one added');
    const merged = store.history.value;
    recent();
    recent();
    await arrived(4);
    assert.equal(store.history.value, merged, 'an empty delta leaves history alone');
    recent();
    await arrived(5);
    assert.equal(store.history.value, merged, 'a failed delta leaves history alone');
    change = replaced(merged);
    held.resolve();
    await change;
    assert.deepEqual(store.history.value, [d, c, b, settledA]);
    assert.deepEqual(reads, ['/api/history', `/api/history?after=${encodeURIComponent(at(3))}`, ...Array(3).fill(`/api/history?after=${encodeURIComponent(at(5))}`)], 'one full read, then one delta per recent change from the held cursor');
  } finally {
    globalThis.fetch = originalFetch;
    store.history.value = null;
  }
});
