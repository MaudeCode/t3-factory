import { manageCleanup, cleanupRequestSchema, readCleanupCatalog, refreshCleanupCatalog } from './cleanup.ts';
// One ledger owner, independent operation lifecycles. Only work on the same resource is ordered.
import { PROVIDERS } from '../web/lib/format.js';
import type { Server } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { ConfigCache, providerKey, SUPPORTED_DRIVERS, type Config } from './config.ts';
import { Store } from './store.ts';
import { openRuntime } from './runtimes.ts';
import type { Runtime } from './runtime.ts';
import { EPIC_READ_MS, type Tracker } from './tracker.ts';
import { openTracker } from './trackers.ts';
import { cycle, skips, reconcile, refreshInventory, pendingReviews, pendingRepairs, pruneActivityMarkers, cleanupNextWorkspace, nextDeadline, stopJob, markPhase, dismissDeletedJob, cancelPlan, dismissPlanTicket, setPlanOverrides, setPlanProvider, orderPlans, refreshQuota, weeklyResets, TRIAGE_RESULTS, type CycleOptions, type Clients, type Decision } from './scheduler.ts';
import { log, verboseLog, quietDecision, safeError } from './log.ts';
import { collectSessionTickets, dismissSessionTicket, recordSessionTicketsFailure } from './session-tickets.ts';
import { refuseRunCaller, serveControl, type ControlCommand, type ControlResult } from './control.ts';
import { ticketDetail, epicDetail } from './ticket-detail.ts';
import { readOperation, savedOperations } from './operations.ts';
import { recoverOperation, resumesAnswer, runManualRequest } from './manual-request.ts';
import { ReadContext, readPhase, waitFor, backgroundRead } from './read-context.ts';
import { GitHub } from './github-client.ts';
import { sweepTimeReports } from './time-report.ts';
import { CowtailNotifier, cowtailSettings, type CowtailSettings } from './cowtail.ts';
import { modelCatalog, sourceCatalog, applySchedule } from './settings.ts';
import { admitTriage, inboxes, matchedReports, openReports, resolveReport, promotedTickets, triagePass, triageQueue, type Admission } from './triage.ts';
import { triageVerifier } from './triage-sandbox.ts';

const EVENT_SETTLE_MS = 25;
/** Quota recovery retries after these delays, then every 30 seconds until a fresh reading arrives. */
const QUOTA_RETRY_SECONDS = [1, 2, 5, 10, 30];
// Lanes a wake reason cannot give new input. Inbox triage reads Kanvil, config, allowance and stored triage events; a T3 thread changes none of them.
const LANES_UNCHANGED_BY = new Map([['t3', ['inbox-triage']]]);
/** A quiet lane with unchanged inputs still runs a full pass this often, so time policies such as quota reserves and run timeouts are rechecked. */
const QUIET_RECHECK_SECONDS = 300;
type AdmissionInputs = { t3: string | undefined; tracker: number | undefined; store: number; config: Config };
/** Without verbose logging, a pass is logged when its wake reason or outcome changes, or when it takes longer than this. */
const SLOW_PASS_MS = 5_000;
// Background cleanup-catalog refreshes start at most this often; reads overlay live job state meanwhile.
const INVENTORY_SPACING_MS = 30_000;

export class FactoryService {
  private store!: Store;
  private runtime!: Runtime;
  private github?: GitHub;
  private runtimeSettings = '';
  private configSnapshot?: string;
  private trackerSettings = '';
  private stream?: AbortController;
  private tracker?: Promise<Tracker>; // one service-owned client and subscription shared by every caller
  private control?: Server;
  private configured?: Config;
  private timer?: NodeJS.Timeout;
  private settle?: NodeJS.Timeout;
  private quotaTimer?: NodeJS.Timeout;
  private readonly quotaRecovery = new Map<string, { attempt: number; timer?: NodeJS.Timeout }>();
  private cleanupTimer?: NodeJS.Timeout;
  private cleanupQueued = false;
  private inventoryTimer?: NodeJS.Timeout;
  private inventoryRunning = false;
  private inventoryStartedAt = 0;
  private inventoryAgain?: 'later' | 'now';
  private collectionTimer?: NodeJS.Timeout;
  private collectionQueued = false;
  private collectionAgain = false;
  private readonly inspections = new Map<string, AbortController>();
  private readonly cleanupVisited = new Set<string>();
  private readonly operations = new Map<symbol, { foreground: boolean; reason: string; context: ReadContext; id?: string; queuedAt: string; startedAt: string; done: Promise<unknown> }>();
  private readonly lanes = new Map<string, { again: boolean; done: Promise<void> }>();
  // Per admission lane: its last quiet decision with the inputs and deadline it holds for, and its last logged wake reason and outcome.
  private readonly quiet = new Map<string, { inputs: AdmissionInputs; decision: Decision; dueAt: number }>();
  private inventoryReading?: { config: Config; key: string; dueAt: number };
  private readonly passLog = new Map<string, string>();
  // true forces the next pass for every waiting report; a set forces it for those reports alone.
  private forceTriage: boolean | Set<string> = false;
  // Inboxes the tracker refused writes for; a restart starts empty and a config reload clears them, so either tries again.
  private readonly triageHolds = new Map<string, string>();
  private statusTimer?: NodeJS.Timeout;
  private storedWork?: string;
  private readonly eventLoop = monitorEventLoopDelay({ resolution: 20 });
  private readonly retiredClients = new Set<Promise<void>>();
  private readonly requests = new Map<string, Promise<ControlResult>>();
  private readonly uncertainRequests = new Set<string>();
  private stopped = false;
  private shutdown?: Promise<void>;
  private readonly abort = new AbortController();
  private readonly verifyTriage = triageVerifier(this.abort.signal);
  private stateDir = '';
  private readonly config: ConfigCache;
  private pollSeconds = 60;
  private cowtail?: CowtailSettings;
  private readonly openTracker: typeof openTracker;
  constructor(configPath: string, options: { openTracker?: typeof openTracker } = {}) { this.config = new ConfigCache(configPath); this.openTracker = options.openTracker ?? openTracker; }

  async start() {
    const { config: c, serialized } = this.config.read();
    this.pollSeconds = c.pollSeconds;
    this.configSnapshot = serialized;
    this.stateDir = c.stateDir;
    this.store = new Store(c.stateDir);
    if (!this.store.claim()) throw new Error('Another scheduler owns this state directory');
    if (!process.env.GH_HOST || process.env.GH_HOST === 'github.com') {
      this.github = new GitHub();
    }
    const resumed: CycleOptions[] = [];
    for (const operation of savedOperations(c.stateDir, true)) if (operation.command) {
      if (resumesAnswer(this.store, operation)) { resumed.push(operation.command); continue; }
      if (['running', 'uncertain'].includes(operation.state)) recoverOperation(this.stateDir, this.store, operation);
      if (operation.state === 'uncertain') this.uncertainRequests.add(operation.id);
    }
    this.store.onCleanupChange = () => this.scheduleInventory();
    this.cowtail = cowtailSettings(c);
    this.store.onEvent = new CowtailNotifier(this.store, () => this.cowtail).notify;
    this.connectRuntime(c);
    this.control = serveControl(c.stateDir, (command, receivedAt) => this.handle(command, receivedAt));
    this.config.watchChanges(() => this.onConfigChange());
    this.wake('start');
    for (const options of resumed) void this.request(c, options);
    this.scheduleQuota(c, true);
    this.eventLoop.enable();
    log('service-started', { pid: process.pid, stateDir: c.stateDir });
  }

  // macOS may deliver duplicate or delayed startup events. Only changed settings need a pass.
  private onConfigChange() {
    if (this.stopped) return;
    let snapshot: string | undefined;
    try { const reading = this.config.read(); this.pollSeconds = reading.config.pollSeconds; snapshot = reading.serialized; } catch { /* A broken configuration still needs its diagnostic pass. */ }
    if (snapshot !== undefined && snapshot === this.configSnapshot) return;
    this.configSnapshot = snapshot;
    this.wake('config');
  }

  // Only operations already in flight can hold the previous client. Track the close itself so shutdown
  // waits for it exactly once, even when the old tracker is still connecting.
  private retire(client: Runtime | Promise<Tracker>) {
    const closing = Promise.allSettled([...this.operations.values()].map(item => item.done))
      .then(async () => (await client).close())
      .catch(error => log('client-retirement-failed', { message: safeError(error) }))
      .finally(() => this.retiredClients.delete(closing));
    this.retiredClients.add(closing);
  }

  // A new T3 client and shell stream whenever the connection settings change, so an edit applies without a restart.
  private connectRuntime(c: Config) {
    this.stream?.abort();
    if (this.runtime) this.retire(this.runtime);
    this.runtime = openRuntime(c, { persistent: true }); this.runtimeSettings = JSON.stringify(c.runtime);
    this.watchQuota(this.runtime);
    if (this.stopped) return;
    const stream = new AbortController(); this.stream = stream;
    this.abort.signal.addEventListener('abort', () => stream.abort(), { once: true, signal: stream.signal });
    void this.runtime.subscribeChanges(change => this.onRuntimeChange(change), stream.signal, error => log('t3-stream-error', { message: safeError(error) }));
  }
  stop() { return this.shutdown ??= this.shutdownService(); }
  private async shutdownService() {
    this.stopped = true;
    for (const controller of this.inspections.values()) controller.abort();
    this.abort.abort();
    this.github?.close();
    for (const item of this.operations.values()) if (!item.foreground) item.context.stopBackground();
    this.resetQuotaRecovery();
    clearTimeout(this.timer); clearTimeout(this.settle); clearTimeout(this.quotaTimer); clearTimeout(this.cleanupTimer); clearTimeout(this.collectionTimer); clearTimeout(this.inventoryTimer);
    this.config.close();
    await new Promise<void>(resolve => this.control ? this.control.close(() => resolve()) : resolve());
    await this.drainWork();
    await this.tracker?.then(k => k.close()).catch(() => {});
    await this.runtime.close();
    await Promise.allSettled(this.retiredClients);
    clearTimeout(this.statusTimer); this.eventLoop.disable();
    this.flushWork();
    this.store.close();
  }

  private onRuntimeChange(change: 'providers' | 'runs') {
    if (this.stopped) return;
    if (change === 'providers') {
      for (const workKind of ['tickets', 'chains', 'upstream'] as const) this.scheduleAdmissions('providers', workKind);
      return;
    }
    if (!this.settle) this.settle = setTimeout(() => { this.settle = undefined; this.wake('t3'); }, EVENT_SETTLE_MS);
  }

  // Each domain coalesces only its own wake bursts. No domain owns another domain's worker.
  wake(reason: string) {
    if (this.stopped) return;
    if (reason === 'config') { clearTimeout(this.timer); this.timer = undefined; this.triageHolds.clear(); }
    // Maintenance cadence belongs to the service, even when no admission can run.
    // Ordinary events cannot postpone this fallback indefinitely.
    this.timer ??= setTimeout(() => { this.timer = undefined; this.wake('timer'); }, this.pollSeconds * 1000);
    this.runLane('reconcile', async () => {
      const c = this.configure(), tracker = await this.ensureTracker(c);
      await reconcile(c, this.store, this.runtime, tracker, (await this.runtime.snapshot()).runs, true, false, this.github);
      if (!this.stopped) this.scheduleAdmissions(reason, 'tickets');
      await sweepTimeReports(c, this.store, this.runtime, tracker, this.github);
    });
    this.runLane('inventory', async () => {
      const c = this.configure(), tracker = await this.ensureTracker(c);
      const t3 = this.runtime.admissionRevision(), reading = tracker.synchronized ? tracker.readingKey : undefined;
      // Capture inputs before awaiting reads. Publishing upNext itself changes the admission revision.
      const { jobs, plans } = this.store.statusRevisions();
      const key = JSON.stringify([t3, reading, jobs, plans, this.store.get('lastProject')]);
      const held = this.inventoryReading, now = Date.now();
      if (held?.config === c && held.key === key && now < held.dueAt) return;
      this.inventoryReading = undefined;
      const complete = await refreshInventory(c, this.store, this.runtime, tracker);
      if (complete && t3 !== undefined && reading !== undefined) this.inventoryReading = { config: c, key, dueAt: now + EPIC_READ_MS };
      if (!this.stopped) this.scheduleAdmissions(reason, 'tickets');
    });
    this.scheduleAdmissions(reason, 'tickets');
    this.scheduleAdmissions(reason, 'chains');
    this.scheduleAdmissions(reason, 'upstream');
    // Each pass begins here, so a followed workflow run is read again on every pass until it finishes.
    for (const [lane, on, jobs, read] of [['upstream-sources', (c: Config) => c.upstream?.enabled, 'upstream', pendingReviews], ['repair-sources', (c: Config) => c.repair.enabled, 'repair', pendingRepairs]] as const) this.runLane(lane, async () => {
      const c = this.configure();
      if (!on(c)) return;
      await read(c, this.store, this.store.jobSummaries(jobs));
      if (!this.stopped) this.scheduleAdmissions(reason, 'upstream');
    });
    if (reason === 'timer') this.runLane('activity-markers', () => pruneActivityMarkers(this.runtime, this.store));
    if (!LANES_UNCHANGED_BY.get(reason)?.includes('inbox-triage')) this.triage();
    this.scheduleCleanup(true); this.scheduleCollection();
    const now = reason === 'start' || reason === 'config';
    if (reason === 'config') this.scheduleQuota(undefined, true);
    if (now || !this.store.hasValue('cleanupCatalog') || Date.now() - this.inventoryStartedAt >= this.pollSeconds * 1000) this.scheduleInventory(now);
  }

  // One pass owns the bounded triage workers. Publish the queue even while triage is off.
  // Triage now marks the next pass forced; a request during a pass forces the coalesced follow-up.
  private triage() {
    this.runLane('inbox-triage', async () => {
      const forced = this.forceTriage, force = !!forced, only = forced instanceof Set ? forced : undefined;
      this.forceTriage = false;
      const c = this.configure();
      if (!inboxes(c).length) { this.store.set('triageStreams', '[]'); this.store.set('triageReports', '[]'); this.store.set('triageMatches', '[]'); return; }
      const tracker = await this.ensureTracker(c);
      const publish = (running?: Parameters<typeof triageQueue>[2]) => {
        this.store.set('triageStreams', JSON.stringify(triageQueue(c, tracker, running)));
        this.store.set('triagePromoted', JSON.stringify(promotedTickets(c, tracker, this.store.events(TRIAGE_RESULTS, undefined, 'triage'))));
        // ponytail: a result older than the newest 500 triage entries loses its reason and shows its label alone.
        this.store.set('triageReports', JSON.stringify(openReports(c, tracker, this.store.events(500, undefined, 'triage'), running, this.store)));
        this.store.set('triageMatches', JSON.stringify(matchedReports(c, tracker, this.store, JSON.parse(this.store.get('triageMatches') || '[]'))));
      };
      const active = new Map<string, number>();
      let providers: Admission['providers'];
      const budget = async () => {
        const admission = await admitTriage(this.configure(), this.runtime, this.store, active, force, this.verifyTriage);
        providers = admission.providers;
        return admission;
      };
      const results = await triagePass(c, this.store, tracker, { force, only, budget, holds: this.triageHolds, signal: this.abort.signal, onRun: publish,
        releases: repository => this.github?.releases(repository) ?? Promise.reject(new Error('no GitHub connection')) });
      if (results.length) { this.store.set('triageDecision', JSON.stringify({ at: new Date().toISOString(), results, providers })); }
      // What the owner sent by hand goes on to promotion past the same limits: a forced pass that leaves an actionable report forces the next.
      // A match that needs a source check wrote nothing to the tracker, so no event would start its pass.
      const recheck = results.some(r => r.recheck), forceNext = force && (recheck || results.some(r => r.outcome === 'triaged' && r.verdict === 'actionable'));
      if (forceNext) this.forceTriagePass(only);
      if (forceNext || recheck) this.triage();
    });
  }

  // A request for every waiting report covers any single ones already asked for.
  private forceTriagePass(only?: ReadonlySet<string>) {
    this.forceTriage = !only || this.forceTriage === true ? true : new Set([...this.forceTriage || [], ...only]);
  }

  private scheduleAdmissions(reason: string, workKind: NonNullable<Clients['workKind']>) {
    for (const driver of SUPPORTED_DRIVERS) this.runLane(`${workKind}:${driver}`, async () => {
      const c = this.configure();
      const matches = (model: Config['models'][number]) => model.model.instanceId === driver || !(SUPPORTED_DRIVERS as readonly string[]).includes(model.model.instanceId);
      const limit = c.concurrency[providerKey(driver)];
      if (workKind === 'chains') {
        const plans = this.store.plans('active');
        if (!plans.length) return;
        // One lane still observes completion when all capacities are zero. Only a chain that overrides provider limits launches on a provider set to Off.
        const allOff = PROVIDERS.every(p => c.concurrency[p.concurrency] === 0);
        if (limit === 0 && !(allOff && driver === 'codex') && !plans.some(plan => skips({ manual: true, overrideLimits: plan.overrideLimits }).has('providers'))) return;
      } else {
        if (limit === 0) return;
        if (workKind === 'tickets' ? !c.enabled : !c.upstream?.enabled && !c.repair.enabled) return;
        if (!c.models.some(model => model.automatic && matches(model))) return;
      }
      await this.pass({}, reason, 0, workKind, driver);
    });
  }

  private runLane(reason: string, work: () => Promise<void>) {
    const running = this.lanes.get(reason);
    if (running) { running.again = true; return; }
    const lane = { again: false, done: Promise.resolve() };
    this.lanes.set(reason, lane);
    lane.done = (async () => {
      do {
        lane.again = false;
        try { await this.enqueue(work, false, { reason }); }
        catch (error) { if (!this.stopped) log('background-pass-failed', { reason, message: safeError(error) }); }
      } while (lane.again && !this.stopped);
    })().finally(() => { this.lanes.delete(reason); if (lane.again && !this.stopped) this.runLane(reason, work); });
  }

  private enqueue<T>(work: (queueWaitMs: number) => Promise<T>, foreground = true, metadata: { reason?: string; context?: ReadContext; id?: string } = {}): Promise<T> {
    const context = metadata.context ?? new ReadContext();
    context.onStage = () => this.publishWork();
    const key = Symbol(), started = performance.now(), at = new Date().toISOString();
    const result = Promise.resolve().then(() => context.run(() => work(0)));
    this.operations.set(key, { foreground, reason: metadata.reason ?? (foreground ? 'command' : 'maintenance'), context, id: metadata.id, queuedAt: at, startedAt: at, done: result });
    this.publishWork();
    return result.finally(() => {
      this.operations.delete(key);
      this.publishWork();
      if (verboseLog()) log('work', { lane: metadata.reason ?? 'command', requestId: metadata.id, ms: Math.round(performance.now() - started), waitMs: 0 });
    });
  }

  private async drainWork() { while (this.operations.size || this.lanes.size) await Promise.allSettled([...this.operations.values()].map(item => item.done).concat([...this.lanes.values()].map(lane => lane.done))); }
  // Age is live: `health` passes the current time, while the stored view leaves it out so it only changes when an operation does.
  private workView(now?: number) {
    const operations = [...this.operations.values()].map(item => ({ reason: item.reason, requestId: item.id, queuedAt: item.queuedAt, startedAt: item.startedAt, ...(now === undefined ? {} : { ageMs: now - Date.parse(item.startedAt) }), stage: item.context.stage }));
    return { queueDepth: 0, active: operations[0] ?? null, operations };
  }
  private workStatus() { return { ...this.workView(Date.now()), eventLoop: this.eventLoopDelay() }; }
  private eventLoopDelay() { return { maxMs: this.eventLoop.max / 1e6, p99Ms: this.eventLoop.percentile(99) / 1e6 }; }
  // The operations view is the one status field only this process knows; it reaches the Store at most once a second, and only when an operation started, ended or changed stage.
  private publishWork() {
    if (this.statusTimer) return;
    this.statusTimer = setTimeout(() => { this.statusTimer = undefined; this.flushWork(); }, 1000);
    this.statusTimer.unref();
  }
  private flushWork() {
    if (!this.store) return;
    try {
      const view = this.workView(), key = JSON.stringify(view);
      if (key === this.storedWork) return;
      // Event-loop delay rides along with a write that happens anyway; it never causes one.
      this.store.set('serviceWork', JSON.stringify({ ...view, eventLoop: this.eventLoopDelay() }));
      this.storedWork = key;
    } catch (error) { log('work-status-failed', { message: safeError(error) }); }
  }

  // Cleanup owns its sweep; each step retains the existing job/path safety boundary.
  private scheduleCleanup(newSweep = false) {
    if (this.stopped) return;
    if (newSweep) this.cleanupVisited.clear();
    if (this.cleanupQueued) return;
    this.cleanupQueued = true;
    this.cleanupTimer = setTimeout(() => void this.enqueue(async () => {
      let more = false;
      try {
        if (this.stopped) return;
        const c = this.configure(), tracker = await this.ensureTracker(c);
        more = await cleanupNextWorkspace(c, this.store, this.runtime, tracker, this.cleanupVisited, { signal: this.abort.signal });
      } catch (error) { log('workspace-maintenance-failed', { message: safeError(error) }); }
      finally {
        this.cleanupQueued = false;
        if (more) this.scheduleCleanup();
      }
    }, false, { reason: 'workspace-cleanup' }), 0);
  }

  // One pending refresh absorbs every trigger. Background triggers wait until INVENTORY_SPACING_MS after the last start;
  // `now` (owner, start, config) replaces a waiting refresh, or follows a running one at once.
  private scheduleInventory(now = false) {
    if (this.stopped) return;
    if (now) this.store.set('cleanupCatalogRefresh', JSON.stringify({ refreshing: true }));
    if (this.inventoryRunning) { if (this.inventoryAgain !== 'now') this.inventoryAgain = now ? 'now' : 'later'; return; }
    if (this.inventoryTimer && !now) return;
    clearTimeout(this.inventoryTimer);
    this.inventoryTimer = setTimeout(() => { this.inventoryTimer = undefined; this.inventoryRunning = true; void this.refreshInventory(); }, now ? 0 : Math.max(0, this.inventoryStartedAt + INVENTORY_SPACING_MS - Date.now()));
  }

  private refreshInventory() {
    return this.enqueue(async () => {
      this.inventoryStartedAt = Date.now();
      try {
        if (this.stopped) return;
        await refreshCleanupCatalog(this.configure(), this.store, this.runtime, this.abort.signal);
      } catch (error) {
        if (!this.stopped) {
          this.store.set('cleanupCatalogRefresh', JSON.stringify({ refreshing: false, errors: [{ repository: 'Inventory', message: safeError(error) }] }));
        }
      } finally {
        this.inventoryRunning = false;
        const again = this.inventoryAgain; this.inventoryAgain = undefined;
        if (again) this.scheduleInventory(again === 'now');
      }
    }, false, { reason: 'cleanup-inventory' });
  }

  // Session collection owns bounded batches and durable cursors, independent of admission.
  private scheduleCollection() {
    if (this.stopped) return;
    if (this.collectionQueued) { this.collectionAgain = true; return; }
    this.collectionQueued = true;
    this.collectionTimer = setTimeout(() => void this.enqueue(async () => {
      this.collectionAgain = false;
      let more = false;
      try {
        if (this.stopped) return;
        const c = this.configure(), tracker = await this.ensureTracker(c);
        more = await collectSessionTickets(c, this.store, this.runtime, tracker);
      } catch (error) {
        // A batch that could not even start (bad config, no tracker client) is a failure the page must show too.
        recordSessionTicketsFailure(this.store, [{ step: 'start', cause: safeError(error) }]);
      }
      finally {
        this.collectionQueued = false;
        if (more || this.collectionAgain) this.scheduleCollection();
      }
    }, false, { reason: 'session-tickets' }), 0);
  }

  private async handle(command: ControlCommand, receivedAt = new Date().toISOString()): Promise<ControlResult> {
    if (command.type === 'health' && !command.catalog) return { code: 0, data: { ok: true, pid: process.pid, ...this.workStatus() } };
    if (this.stopped) return { code: 1, data: { message: 'The scheduler is stopping' } };
    if (command.type === 'health') return this.enqueue(async () => {
      const c = this.configure(), runtime = this.runtime, settings = this.trackerSettings;
      const data = command.catalog === 'sources' ? await sourceCatalog(runtime, await this.ensureTracker(c)) : await modelCatalog(runtime);
      if (runtime !== this.runtime || settings !== this.trackerSettings) throw new Error('Settings changed during the catalog read. Refresh settings.');
      return { code: 0, data };
    }, true, { reason: command.catalog === 'sources' ? 'sources' : 'model-catalog' });
    if (command.type === 'wake') { this.wake(command.reason ?? 'command'); return { code: 0, data: { ok: true } }; }
    if (command.type === 'triage-run') { this.forceTriagePass(command.ticketId ? new Set([command.ticketId]) : undefined); this.triage(); return { code: 0, data: { queued: true } }; }
    if (command.type === 'triage-report') return this.enqueue(async () => {
      const c = this.configure(), result = await resolveReport(c, this.store, await this.ensureTracker(c), command.ticketId, command.action, command.confirmation, command.reason);
      if (!this.stopped) {
        if (result && command.override && command.action !== 'close') this.forceTriagePass(new Set([command.ticketId]));
        this.triage();
      }
      return result ? { code: 0, data: result } : { code: 1, data: { message: 'That report is not open in a configured inbox, and has no confirmed match to take back' } };
    }, true, { reason: command.type });
    if (command.type === 'ticket' || command.type === 'epic') return this.enqueue(async () => {
      const c = this.configure(), tracker = await this.ensureTracker(c);
      const detail = command.type === 'epic' ? await epicDetail(c, tracker, command.id) : await ticketDetail(c, tracker, command.key, !command.agent);
      return detail ? { code: 0, data: detail } : { code: 1, data: { notFound: true, message: command.type === 'epic' ? 'Epic not found' : 'Ticket not found' } };
    }, true, { reason: command.type });
    // Stamped on receipt, not behind a pass in the queue: one synchronous check and journal write.
    if (command.type === 'job-phase') return markPhase(this.store, command);
    if (command.type === 'job-stop') {
      const result = await this.enqueue(() => this.store.exclusive([`job:${command.jobId}`], () => {
        this.configure();
        return stopJob(this.store, this.runtime, command.jobId);
      }), true, { reason: 'job-stop' });
      this.wake('job-stop');
      return { code: 0, data: result };
    }
    if (command.type === 'job-dismiss') {
      const c = this.configure();
      const result = await this.enqueue(() => dismissDeletedJob(c, this.store, this.runtime, () => this.ensureTracker(c), command.jobId, command.resetTicket), true, { reason: 'job-dismiss' });
      return { code: 0, data: result };
    }
    if (command.type === 'session-dismiss') {
      const result = await this.enqueue(async () => dismissSessionTicket(this.store, command.taskId));
      return { code: 0, data: result };
    }
    if (command.type === 'plan-cancel') {
      const result = await this.enqueue(async () => cancelPlan(this.store, command.planId));
      return { code: 0, data: result };
    }
    if (command.type === 'plan-dismiss') {
      const result = await this.enqueue(async () => dismissPlanTicket(this.store, command.planId, command.taskId));
      this.wake('plan-dismiss');
      return { code: 0, data: result };
    }
    const refused = await refuseRunCaller(command, () => this.store.activeJobs(), async () => (await this.runtime.snapshot(true, true)).runs);
    if (refused) return refused;
    if (command.type === 'plan-override') {
      // A pass in flight takes the plan's overrides from the store at each launch and save, so it keeps this change.
      const result = await this.enqueue(async () => setPlanOverrides(this.store, command.planId, command.overrideLimits));
      this.wake('plan-override');
      return { code: 0, data: result };
    }
    if (command.type === 'plan-provider') {
      // A pass in flight takes the plan's provider and model from the store at each launch and save, so it keeps this change.
      const c = this.configure();
      const result = await this.enqueue(async () => setPlanProvider(c, this.store, command.planId, { provider: command.provider, model: command.model }));
      this.wake('plan-provider');
      return { code: 0, data: result };
    }
    if (command.type === 'plan-order') {
      // A pass in flight keeps the order it read; the wake starts one on the new order.
      const result = await this.enqueue(async () => orderPlans(this.store, command.planIds));
      this.wake('plan-order');
      return { code: 0, data: result };
    }
    if (command.type === 'cleanup-cancel') { this.inspections.get(command.inspectionId)?.abort(); return { code: 0, data: { cancelled: this.inspections.has(command.inspectionId) } }; }
    if (command.type === 'cleanup') {
      const input = cleanupRequestSchema.parse(command.input);
      if (input.type === 'inventory') {
        const c = this.config.read().config, data = readCleanupCatalog(c, this.store, input.offset, input.limit, input);
        if (input.refresh || !data.checkedAt) this.scheduleInventory(!!input.refresh);
        return { code: 0, data: { ...data, refreshing: data.refreshing || !!input.refresh } };
      }
      const inspectionId = 'inspectionId' in input ? input.inspectionId : undefined;
      const controller = new AbortController();
      if (inspectionId && this.inspections.has(inspectionId)) throw new Error('Inspection ID is already queued or running');
      if (inspectionId) this.inspections.set(inspectionId, controller);
      try {
        const result = await this.enqueue(async () => {
          controller.signal.throwIfAborted();
          const c = this.configure();
          // Inspection also verifies tracker evidence when present. Lazy connection keeps inventory available during tracker outages.
          const lazy = { task: async (id: string) => (await this.ensureTracker(c)).task(id) } as Tracker;
          return await manageCleanup(c, this.store, this.runtime, lazy, input, command.operator ?? 'local operator', { signal: controller.signal });
        });
        return { code: 0, data: result };
      } finally { if (inspectionId) this.inspections.delete(inspectionId); }
    }
    if (command.type === 'once') {
      const result = await this.enqueue(queueWaitMs => this.pass(command.options as CycleOptions, 'once', queueWaitMs));
      return { code: result.reason === 'error' || (result as { triageSandbox?: { ok: boolean } }).triageSandbox?.ok === false ? 1 : 0, data: result };
    }
    return this.request(this.config.read().config, command.options as CycleOptions, receivedAt);
  }

  private request(c: Config, manual: CycleOptions, receivedAt?: string) {
    return runManualRequest(c, this.store, manual, this.enqueue.bind(this), (options, wait) => this.pass(options, 'dispatch', wait), this.requests, operation => { if (operation.state === 'uncertain') this.uncertainRequests.add(operation.id); }, receivedAt);
  }


  // Allowance readings stay within quota.maxAgeSeconds even when nothing else happens.
  private scheduleQuota(c?: Config, now = false) {
    clearTimeout(this.quotaTimer);
    if (this.stopped) return;
    this.quotaTimer = setTimeout(() => this.runLane('quota-refresh', async () => {
      if (this.stopped) return;
      let current: Config | undefined;
      try { current = this.config.read().config; await refreshQuota(current, this.store, this.runtime, () => this.config.read().config); }
      catch (error) { log('quota-refresh-failed', { message: safeError(error) }); }
      finally { this.scheduleQuota(current ?? c); } // an unreadable config keeps the last cadence rather than stopping the refreshes
    }), now ? 0 : Math.max(15, (c?.quota.maxAgeSeconds ?? 300) / 2) * 1000);
  }

  // One recovery lifecycle per provider instance. Failure reports from timers, streams and foreground
  // reads join the running lifecycle; only its own retry advances the backoff. A fresh reading ends it
  // and wakes admission through the normal lanes, which keep their current pauses and limits.
  private watchQuota(runtime: Runtime) {
    this.resetQuotaRecovery();
    runtime.onQuota = (instanceId, healthy) => {
      if (this.stopped || runtime !== this.runtime) return;
      if (healthy) this.recoverQuota(instanceId);
      else if (!this.quotaRecovery.has(instanceId)) { log('quota-recovery-started', { instanceId }); this.retryQuota(instanceId, { attempt: 0 }); }
    };
  }
  private resetQuotaRecovery() {
    for (const entry of this.quotaRecovery.values()) clearTimeout(entry.timer);
    this.quotaRecovery.clear();
  }
  private recoverQuota(instanceId: string) {
    const entry = this.quotaRecovery.get(instanceId);
    if (!entry) return;
    clearTimeout(entry.timer); this.quotaRecovery.delete(instanceId);
    log('quota-recovered', { instanceId, attempts: entry.attempt });
    for (const workKind of ['tickets', 'chains', 'upstream'] as const) this.scheduleAdmissions('quota-recovered', workKind);
  }
  private retryQuota(instanceId: string, entry: { attempt: number; timer?: NodeJS.Timeout }) {
    this.quotaRecovery.set(instanceId, entry);
    const t3 = this.runtime, delay = QUOTA_RETRY_SECONDS[Math.min(entry.attempt, QUOTA_RETRY_SECONDS.length - 1)] * 1000;
    entry.timer = setTimeout(() => void this.enqueue(async () => {
      entry.timer = undefined;
      const current = () => !this.stopped && this.runtime === t3 && this.quotaRecovery.get(instanceId) === entry;
      if (!current()) return;
      let fresh = false;
      try {
        const c = this.config.read().config;
        fresh = !c.models.some(p => p.model.instanceId === instanceId) || await refreshQuota(c, this.store, t3, () => this.config.read().config, instanceId);
      } catch (error) { log('quota-refresh-failed', { instanceId, message: safeError(error) }); }
      if (!current()) return;
      if (fresh) this.recoverQuota(instanceId);
      else { entry.attempt++; this.retryQuota(instanceId, entry); }
    }, false, { reason: 'quota-recovery' }), delay);
  }

  private ensureTracker(c: Config): Promise<Tracker> {
    return readPhase('kanvil.connect', async signal => {
      const pending = this.tracker ??= new ReadContext().run(async () => {
        const client = this.openTracker(c);
        await client.connect(this.abort.signal);
        // Without a push feed the pollSeconds timer is the only wake: every pass then reads the tracker.
        void client.subscribe?.(event => {
          if (this.stopped || this.tracker !== pending) return;
          if (!event || /^(project|workspace|workflow)\./.test(event.type)) this.store.set('sessionCatalog', 'null');
          // Refresh a collected row as soon as its native ticket changes.
          this.store.invalidateSessionTickets(event);
          this.wake('kanvil');
        }, this.abort.signal, error => log('kanvil-stream-error', { message: safeError(error) }));
        return client;
      });
      void pending.catch(() => { if (this.tracker === pending) this.tracker = undefined; });
      return waitFor(pending, signal);
    });
  }

  // The settings on disk after any due schedule timer. Every admission and every launch's last check reads them here,
  // so nothing starts past a timer.
  private settings(verify = false): Config {
    const c = this.config.read(verify).config, scheduled = applySchedule(this.config.path, c, () => weeklyResets(c, this.store, this.runtime));
    if (!scheduled) return c;
    this.config.invalidate();
    this.store.record('schedule', scheduled.text); log('schedule', scheduled);
    return this.config.read().config;
  }

  private configure(): Config {
    const c = this.settings();
    if (this.configured === c) return c;
    this.pollSeconds = c.pollSeconds;
    this.cowtail = cowtailSettings(c);
    if (c.stateDir !== this.stateDir) throw new Error('stateDir changed while running; restart the service for a deliberate state migration');
    if (JSON.stringify(c.runtime) !== this.runtimeSettings) { log('t3-settings-changed'); this.connectRuntime(c); }
    const projects = c.projects.filter(p => p.trackerWorkspaceId && p.trackerWorkspaceId !== c.tracker.workspaceId).map(p => [p.trackerProjectId, p.trackerWorkspaceId]);
    const trackerSettings = JSON.stringify({ ...c.tracker, ...(projects.length ? { projects } : {}) });
    if (trackerSettings !== this.trackerSettings) {
      if (this.trackerSettings) log('kanvil-settings-changed');
      if (this.tracker) this.retire(this.tracker);
      this.tracker = undefined;
      this.store.set('sessionCatalog', 'null');
      this.trackerSettings = trackerSettings;
    }
    this.configured = c;
    return c;
  }

  // What admission decides from, apart from the clock. T3 or the tracker is undefined while it cannot report every change.
  private admissionInputs(c: Config, tracker: Tracker): AdmissionInputs {
    return { t3: this.runtime.admissionRevision(), tracker: tracker.synchronized ? tracker.revision : undefined, store: this.store.revision, config: c };
  }
  private logPass(lane: string | undefined, fields: { reason: string; outcome: string; ms: number; queueWaitMs: number; skipped?: true; miss?: string[] }) {
    const key = JSON.stringify([fields.reason, fields.outcome]), previous = lane && this.passLog.get(lane);
    if (lane) this.passLog.set(lane, key);
    if (verboseLog() || !lane || previous !== key || fields.ms > SLOW_PASS_MS) log('pass', fields);
  }

  private async pass(options: CycleOptions, reason: string, queueWaitMs: number, workKind?: Clients['workKind'], providerDriver?: string) {
    const started = performance.now(), lane = workKind && `${workKind}:${providerDriver}`;
    // Take the decision sequence only when this pass decides: a held decision writes nothing.
    let recorder: ReturnType<Store['decisionRecorder']> | undefined;
    const decide = () => recorder ??= this.store.decisionRecorder({ workKind: workKind ?? 'tickets', providerDriver, manual: options.manual });
    let c: Config | undefined;
    try {
      c = this.configure();
      const tracker = await backgroundRead(() => this.ensureTracker(c!));
      // A quiet lane whose inputs have not changed would decide the same: return that decision until a deadline.
      const inputs = lane ? this.admissionInputs(c, tracker) : undefined, held = lane ? this.quiet.get(lane) : undefined;
      const live = inputs?.t3 !== undefined && inputs.tracker !== undefined;
      if (lane) this.quiet.delete(lane);
      // Why a held decision was dropped: the inputs that changed, or its deadline.
      const changed = held && inputs && (Object.keys(inputs) as (keyof AdmissionInputs)[]).filter(key => inputs[key] !== held.inputs[key]);
      const miss = changed?.length ? changed : held && Date.now() >= held.dueAt ? ['deadline'] : undefined;
      if (held && !miss) {
        this.quiet.set(lane!, held);
        this.logPass(lane, { reason, outcome: held.decision.reason, ms: performance.now() - started, queueWaitMs, skipped: true });
        return held.decision;
      }
      const preview = options.manual && options.dryRun;
      const result = await cycle(c, this.store, options, { runtime: this.runtime, tracker, github: this.github, deferCleanup: true, deferReconcile: true, backgroundInventory: true, workKind, providerDriver, decide: preview ? undefined : decide(), currentConfig: () => this.settings(true) });
      if (preview) return result;
      for (const id of this.uncertainRequests) {
        const job = this.store.jobByRequest(id), operation = readOperation(c.stateDir, id);
        if (operation && (job?.thread || job?.reason === 'T3 accepted dispatch' || operation.progress?.planId)) { recoverOperation(c.stateDir, this.store, operation, { job }); this.uncertainRequests.delete(id); }
      }
      if (lane && live && quietDecision(result)) this.quiet.set(lane, { inputs, decision: result, dueAt: Math.min(Date.now() + Math.max(this.pollSeconds, QUIET_RECHECK_SECONDS) * 1000, nextDeadline(c, this.store, result)) });
      this.logPass(lane, { reason, outcome: result.reason, ms: performance.now() - started, queueWaitMs, ...miss ? { miss } : {} });
      return result;
    } catch (error) {
      if (this.stopped && !options.manual) return { reason: 'stopped' };
      const message = safeError(error); log('error', { message, reason, ms: performance.now() - started, queueWaitMs });
      if (!(options.manual && options.dryRun)) decide()({ reason: 'error', message, at: new Date().toISOString() });
      throw error;
    } finally {
      if ((options.manual || reason === 'once') && !options.dryRun && !options.doctor) { this.scheduleCleanup(true); this.scheduleCollection(); }
      }
  }
}
