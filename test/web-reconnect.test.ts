import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../web/lib/store.js';

const state = () => ({ config: { enabled: false, concurrency: {}, projects: [], models: [] }, status: { jobs: [] } });
function setup(t: any) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 0 });
  const document = Object.assign(new EventTarget(), { hidden: false });
  const window = new EventTarget();
  const streams: Stream[] = [];
  class Stream extends EventTarget {
    static CLOSED = 2;
    readyState = 0;
    onerror: null | (() => void) = null;
    closed = false;
    url: string;
    constructor(url: string) { super(); this.url = url; streams.push(this); }
    close() { this.closed = true; this.readyState = 2; }
    fail(closed = true) { this.readyState = closed ? 2 : 0; this.onerror?.(); }
    state() { this.readyState = 1; this.dispatchEvent(new MessageEvent('state', { data: JSON.stringify(state()) })); }
  }
  const restore: (() => void)[] = [];
  for (const [key, value] of Object.entries({ document, window, EventSource: Stream })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    restore.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
  }
  store.applyState(state(), true);
  store.connection.value = 'connecting';
  store.message(null);
  const stop = store.subscribe();
  t.after(() => { stop(); restore.forEach(fn => fn()); });
  const advance = async (ms = 1000) => { t.mock.timers.tick(ms); for (let n = 0; n < 20; n++) await Promise.resolve(); };
  return { streams, document, window, stop, advance };
}

test('deployment recovery retries quietly and resumes live state without losing edits or action errors', async t => {
  const h = setup(t);
  let failing = true, reads = 0;
  t.mock.method(globalThis, 'fetch', async () => { reads++; return failing ? new Response('', { status: 502 }) : Response.json(state()); });
  await h.advance();
  h.streams[0].state();
  store.set(['enabled'], true);
  h.streams[0].fail();
  await h.advance();
  assert.equal(store.notice.value, null, 'deployment HTTP 502 must not become a persistent notification');
  assert.equal(store.connection.value, 'retrying');
  assert.equal(store.unavailable.value, true, 'failed fallback read identifies a private server outage');
  for (let n = 0; n < 40; n++) { h.streams.at(-1)?.fail(); await h.advance(); }
  assert.ok(reads < 30, 'repeated outages back off instead of retrying every tick');
  assert.ok(h.streams.length < 10, 'stream recreation also backs off');
  store.message('Save rejected: configuration changed', true);
  failing = false;
  h.window.dispatchEvent(new Event('online'));
  await h.advance();
  h.streams.at(-1)!.state();
  assert.equal(store.connection.value, 'live');
  assert.equal(store.unavailable.value, false);
  assert.equal(store.config.value.enabled, true, 'unsaved edits survive reconnect');
  assert.match(store.notice.value.text, /Save rejected/, 'recovery preserves an unrelated action error');
  assert.equal(h.streams.filter(s => !s.closed).length, 1);
});

test('recovery serializes reads, aborts on unsubscribe and ignores late stream events', async t => {
  const h = setup(t);
  let reads = 0, signal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', (_url: any, options: any) => {
    reads++; signal = options?.signal;
    return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  });
  await h.advance();
  h.streams[0].fail(false);
  await h.advance();
  h.window.dispatchEvent(new Event('online'));
  h.document.dispatchEvent(new Event('visibilitychange'));
  await h.advance(60000);
  assert.equal(reads, 1);
  h.stop();
  assert.equal(signal?.aborted, true);
  const before = store.connection.value;
  h.streams[0].state();
  assert.equal(store.connection.value, before, 'disposed stream cannot restore live state');
  await h.advance(60000);
  assert.equal(reads, 1);
});

test('an expired session stops recovery and opens sign-in without a retry storm', async t => {
  const h = setup(t);
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async () => { reads++; return new Response('', { status: 401 }); });
  await h.advance();
  h.streams[0].fail();
  await h.advance();
  assert.equal(store.authenticated.value, false);
  await h.advance(60000);
  assert.equal(reads, 1);
  assert.equal(h.streams.filter(s => !s.closed).length, 0);
  assert.equal(store.notice.value, null);
});


test('returning to a visible page restarts the clock, reconnects a stale live stream and cancels stale recovery failures', async t => {
  const h = setup(t);
  let rejectRead!: (error: Error) => void;
  t.mock.method(globalThis, 'fetch', () => new Promise((_resolve, reject) => { rejectRead = reject; }));
  await h.advance();
  h.streams[0].state();
  h.document.hidden = true;
  h.document.dispatchEvent(new Event('visibilitychange'));
  const still = store.clock.value;
  await h.advance(60000);
  assert.equal(h.streams.length, 1, 'hidden tabs do not create connections');
  assert.equal(store.clock.value, still, 'a hidden tab keeps its clock still, so nothing re-renders in the background');
  h.document.hidden = false;
  h.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(store.clock.value, Date.now(), 'the clock catches up as soon as the tab is visible');
  assert.equal(h.streams.length, 2, 'visibility recovery replaces even a stale live stream');
  assert.equal(h.streams[0].closed, true);
  h.streams[1].state();
  rejectRead(new TypeError('Network lost'));
  await h.advance();
  assert.equal(store.connection.value, 'live', 'late background failure cannot undo a fresh stream state');
  assert.equal(store.notice.value, null);
});

test('browser offline closes a stale live stream immediately and online resumes it', async t => {
  const h = setup(t);
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async () => { reads++; return Response.json(state()); });
  await h.advance();
  h.streams[0].state();
  h.window.dispatchEvent(new Event('offline'));
  assert.equal(store.connection.value, 'retrying', 'offline browser must stop reporting a stale stream as Live');
  assert.equal(h.streams[0].closed, true);
  await h.advance(60000);
  assert.equal(h.streams.length, 1, 'offline browsers do not recreate streams');
  assert.equal(reads, 0, 'offline browsers do not send fallback reads');
  h.window.dispatchEvent(new Event('online'));
  assert.equal(h.streams.length, 2);
  h.streams[1].state();
  assert.equal(store.connection.value, 'live');
  assert.equal(store.notice.value, null);
});

test('a silent private route recovers even when the browser stays online', async t => {
  const h = setup(t);
  let reachable = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!reachable) throw new TypeError('Unreachable');
    return Response.json(state());
  });
  await h.advance();
  h.streams[0].state();
  await h.advance(40000);
  h.streams[0].dispatchEvent(new Event('heartbeat'));
  await h.advance(40000);
  assert.equal(h.streams.length, 1, 'a healthy idle stream stays open');
  await h.advance(21000);
  assert.equal(h.streams[0].closed, true);
  assert.equal(store.unavailable.value, true);
  reachable = true;
  store.retryConnection();
  await h.advance(0);
  assert.equal(store.unavailable.value, false, 'a successful state read restores the page');
});

test('unreachable startup retries auth discovery before showing sign-in', async t => {
  const h = setup(t);
  store.authenticated.value = null;
  const seen: string[] = [];
  let reachable = false;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    seen.push(path);
    if (!reachable) throw new TypeError('No route');
    return path === '/api/auth' ? Response.json({ mode: 'oidc', loginUrl: '/auth/login' }) :
      Response.json({ message: 'Sign in' }, { status: 401 });
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://factory.example/') });
  t.after(() => previous ? Object.defineProperty(globalThis, 'location', previous) : Reflect.deleteProperty(globalThis, 'location'));
  await store.initialize();
  assert.equal(store.authenticated.value, null);
  assert.equal(store.unavailable.value, true);
  reachable = true;
  h.window.dispatchEvent(new Event('online'));
  await h.advance(0);
  assert.deepEqual(seen, ['/api/auth', '/api/auth', '/api/state?with=']);
  assert.equal(store.unavailable.value, false);
  assert.equal(store.authenticated.value, false);
  assert.equal(store.auth.value.mode, 'oidc');
});

test('a healthy stream delivers requested sections once and silent or failed streams fall back', async t => {
  const h = setup(t);
  const reads: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    reads.push(url);
    return Response.json({ ...state(), status: { jobs: [], upNext: { tickets: [{ id: 't1' }], held: [] }, epics: [], sessionTickets: { rows: [] } } });
  });
  await h.advance();
  assert.equal(h.streams[0].url, '/api/events?with=', 'a page starts with the base sections only');
  h.streams[0].state();
  const before = store.statusSection('jobs').value;
  // The Queue and its ticket panel both read Up next in the same render.
  store.needSection('upNext'); store.needSection('upNext');
  await h.advance(0);
  assert.deepEqual(reads, [], 'the widened stream supplies the section without an HTTP field read');
  assert.equal(store.statusSection('jobs').value, before, 'existing rows remain visible until the snapshot');
  h.streams[1].dispatchEvent(new MessageEvent('state', { data: JSON.stringify({ ...state(), status: { jobs: [], upNext: { tickets: [{ id: 't1' }], held: [] } } }) }));
  assert.deepEqual(store.statusSection('upNext').value.tickets, [{ id: 't1' }]);
  assert.equal(h.streams.length, 2); assert.equal(h.streams[0].closed, true);
  assert.equal(h.streams[1].url, '/api/events?with=upNext');
  store.needSection('upNext');
  await h.advance(0);
  assert.equal(reads.length, 0); assert.equal(h.streams.length, 2, 'a held section needs no read and no reopen');
  h.streams[1].fail();
  await h.advance(2000);
  assert.equal(h.streams.at(-1)!.url, '/api/events?with=upNext', 'a reconnect keeps the widened set');
  assert.equal(reads.at(-1), '/api/state?with=upNext', 'the fallback read asks for the held set too');
  h.streams.at(-1)!.state();
  store.needSection('epics'); store.needSection('sessionTickets');
  await h.advance(0);
  assert.equal(h.streams.at(-1)!.url, '/api/events?with=upNext,epics,sessionTickets&sessionMeta=1');
  await h.advance(3000);
  assert.equal(reads.at(-1), '/api/state?with=upNext,epics,sessionTickets', 'a silent stream cannot strand new sections');
  assert.deepEqual(store.statusSection('sessionTickets').value.rows, []);
});

test('session metadata preserves the subscribed rows until a full replacement', () => {
  const rows = [{ taskId: 'first' }];
  store.applyState({ ...state(), status: { sessionTickets: { rows, at: 'a', error: null } } });
  const section = store.statusSection('sessionTickets');
  store.applyState({ delta: true, status: {}, sessionMeta: { at: 'b', error: 'offline', total: 1 } });
  assert.equal(section.value.rows, rows);
  assert.deepEqual(section.value, { rows, at: 'b', error: 'offline' });
  store.applyState({ ...state(), status: { sessionTickets: { rows: [], at: 'c', error: null } } });
  assert.deepEqual(section.value.rows, []);
});
