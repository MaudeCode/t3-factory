import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { basename, join } from 'node:path';
import { githubRepoPattern, PROVIDERS, ticketKeyPattern, formatBytes } from '../web/lib/format.js';
import { authHeld } from './provider-auth.ts';
import { SUPPORTED_DRIVERS, providerKey, providerMeta, loadConfig, type Config, type OverrideLimits, type DispatchProvider, type ProviderConfigKey, type Project } from './config.ts';
import { setGitHubClient, openPullRequests, repositoryRefs, ticketArtifacts, branchConflict } from './git-verify.ts';
import type { GitHub } from './github-client.ts';
import { dropAnswersHeldAgain, holdAnswerSchema, answerByRequest, clearHold, answerFor, dropAnswer, type HoldAnswer } from './hold-answer.ts';
import { inventory, upNext, taskOwners, personalActivity, idleBlocked, preparedInventory, dependencyRules, epicHold, cachedRead, readLimiter, type QueueRead, type Skipped, type Queue } from './inventory.ts';
import { log, safeError } from './log.ts';
import { readModelQuota, modelQuota, readModelQuotas, liveModelQuota } from './models.ts';
import { refreshEpics, skips, queuedPlan, cancelPlan, limitHold, taskReader, setNote, decisionHold, createPlanRunner } from './plans.ts';
import { automationHold, acceptsDifficulty, selectTicket, selectAssignment, sourcePaths, taskHold, taskDifficulty, threadsReferencingTicket, branchKind, type Candidate } from './policy.ts';
import { promptFor } from './prompts.ts';
import { readContext, readAll, backgroundRead, backgroundCheckpoint, independentOperation } from './read-context.ts';
import { waitingOnChecks, unconfirmedLaunchDismissed, lateLaunchHasWork, reconcile } from './reconcile.ts';
import type { Runtime, RuntimeRun, RuntimeSnapshot, RuntimeProvider } from './runtime.ts';
import { openRuntime } from './runtimes.ts';
import { jobLabel, type Store, type Job, type Decision, type Plan } from './store.ts';
import { relationsSchema, epicCatalog, type Tracker, type Epic } from './tracker.ts';
import { openTracker } from './trackers.ts';
import { feedbackTarget } from './triage-feedback.ts';
import { triageDoctor } from './triage.ts';
import { pendingReviews, pendingRepairs, releaseState, repairState, type PendingReview } from './watches.ts';
import { availableBytes, git } from './workspace.ts';

export { readAll } from './read-context.ts';
export { log, safeError } from './log.ts';
export { UNCONFIRMED_LAUNCH } from './store.ts';
export { type PendingReview, pendingReviews, pendingRepairs, upstreamRows, repairRows } from './watches.ts';
export { reconcile, markPhase, stopJob, dismissDeletedJob } from './reconcile.ts';
export { cleanupNextWorkspace } from './cleanup.ts';
export { nextDeadline, personalActivity, pruneActivityMarkers, inventory, type Skipped, upNext } from './inventory.ts';
export { skips, blockerTree, chainReady, setPlanOverrides, setPlanProvider, orderPlans, cancelPlan, dismissPlanTicket } from './plans.ts';
export { triageRows, TRIAGE_RESULTS, triageResults, readStatus, readCachedStatus } from './status.ts';

// `auto`: the scheduler resolved Auto to this model; the owner did not name it.
export interface CycleOptions { auto?: boolean; requestId?: string; dryRun?: boolean; doctor?: boolean; manual?: boolean; overrideLimits?: OverrideLimits; ticket?: string; upstream?: string; epic?: string; reconcile?: string; model?: string; provider?: DispatchProvider; chain?: 'first' | 'all'; continuation?: boolean; agent?: boolean; answer?: HoldAnswer }

// A long-lived caller (the service) keeps one T3 client and one connected tracker client across passes;
// a one-shot caller leaves these out and the pass opens and closes its own.
export interface Clients { runtime?: Runtime; tracker?: Tracker; github?: Pick<GitHub, 'pullRequests'>; deferCleanup?: boolean; deferReconcile?: boolean; backgroundInventory?: boolean; workKind?: 'tickets' | 'upstream' | 'chains'; providerDriver?: string; currentConfig?: () => Config; decide?: ReturnType<Store['decisionRecorder']> }
export type { Decision } from './store.ts';

const ticketPreparations = new WeakMap<Store, Map<string, Candidate>>();
// A preparation holds its ticket's lock until it clears its entry. Reading it through isLocked records that admission saw
// the reservation, so its release invalidates a decision the reserved label slot held back.
function preparingLabels(store: Store) {
  return [...(ticketPreparations.get(store)?.values() ?? [])].filter(ticket => store.isLocked(`ticket:${ticket.id}`)).map(ticket => ({ state: 'dispatching' as const, threadId: '', projectId: ticket.projectId, labels: ticket.labels?.map(label => label.name) }));
}

// Queue display is independent of provider admission and completion verification.
export async function refreshInventory(c: Config, store: Store, runtime: Runtime, tracker: Tracker) {
  const { runs } = await runtime.snapshot();
  const jobs = store.activeJobs();
  return publishQueue(c, store, tracker, runs, jobs, await inventory(c, tracker, runs, jobs, store));
}
async function publishQueue(c: Config, store: Store, tracker: Tracker, threads: readonly RuntimeRun[], jobs: Job[], queue: QueueRead) {
  // Nothing starts from this read, so its failure keeps the last rows and never holds up the automatic queue.
  const manual = await inventory(c, tracker, threads, jobs, store, undefined, { off: true }).catch(error => { log('manual-queue-read-failed', { message: safeError(error) }); return null; });
  upNext(c, store, queue, manual);
  await refreshEpics(c, store, tracker);
  await dropAnswersHeldAgain(store, tracker);
  return manual !== null && !store.get('epicsError');
}

const finished = (job: Pick<Job, 'state'>) => ['complete', 'dismissed'].includes(job.state);

function holdsSlot(job: Pick<Job, 'state'>, thread: RuntimeRun | undefined, timeout: number): boolean {
  if (finished(job)) return false;
  if (job.state === 'dispatching') return true;
  if (waitingOnChecks(thread, timeout)) return false;
  return job.state === 'running' || thread?.phase(timeout) === 'executing';
}
// The first thread listed under an ID wins, as a linear search would find it.
function threadsById(threads: readonly RuntimeRun[]) {
  const byId = new Map<string, RuntimeRun>();
  for (const thread of threads) if (!byId.has(thread.id)) byId.set(thread.id, thread);
  return byId;
}

// A bare name can refer to a nested file. Two qualified paths must match in full.
function pathIndex(key: string, projectId: string, paths: string[]) {
  const byName = new Map<string, Set<string>>();
  for (const path of paths) {
    const name = basename(path);
    if (!byName.has(name)) byName.set(name, new Set());
    byName.get(name)!.add(path);
  }
  return { key, projectId, byName };
}

// Share bounded reads across all candidates in a pass. A missing checkout or base ref still
// leaves the ticket's own paths, including while a worker is starting up.
function overlapGuard(c: Config, tracker: Tracker) {
  const cache = new Map<string, Promise<ReturnType<typeof pathIndex>>>(), limit = readLimiter();
  const skipped: { key: string; reason: string; activeTicket: string; paths: string[] }[] = [];
  const read = async (jobs: Job[], runs: readonly RuntimeRun[], projects: Set<string>) => {
    const byThread = threadsById(runs);
    const active = jobs.filter(job => !finished(job) && projects.has(job.projectId));
    return new Map(await readAll(active.map(async job => {
      const tree = byThread.get(job.threadId)?.worktreePath ?? job.thread?.worktreePath;
      const index = await cachedRead(cache, JSON.stringify([job.id, tree]), () => limit(async () => {
        const project = c.projects.find(p => p.trackerProjectId === job.projectId)!;
        const [ticket, diff] = await readAll([
          job.taskId ? tracker.task(job.taskId, job.projectId, true).catch(() => undefined) : undefined,
          tree ? git(tree, ['diff', '--no-ext-diff', '--name-only', '-z', `origin/${project.baseBranch}...HEAD`, '--']).catch(() => '') : '',
        ]);
        return pathIndex(jobLabel(job), job.projectId, [...sourcePaths(ticket ?? { title: job.title ?? '' }), ...diff.split('\0').filter(Boolean)]);
      }));
      return [job.id, index] as const;
    })));
  };
  const defer = (ticket: Candidate, work: Iterable<ReturnType<typeof pathIndex>>) => {
    if (!ticket.paths?.length) return;
    for (const active of work) {
      if (active.projectId !== ticket.projectId || active.key === ticket.key) continue;
      const shared = new Set<string>();
      for (const path of ticket.paths) {
        const name = basename(path), matches = active.byName.get(name);
        if (!matches) continue;
        if (path === name) for (const match of matches) shared.add(match);
        else if (matches.has(path) || matches.has(name)) shared.add(path);
      }
      if (!shared.size) continue;
      const conflict = { key: ticket.key, reason: 'overlapping-active-work', activeTicket: active.key, paths: [...shared].sort() };
      skipped.push(conflict);
      return conflict;
    }
  };
  return { read, defer, skipped };
}

function waitingGate(c: Config, jobs: Job[], threads: readonly RuntimeRun[]) {
  if (c.maxWaitingPRs != null && jobs.filter(j => j.state === 'waiting').length >= c.maxWaitingPRs) return 'waiting-cap';
  if (c.maxValidating == null) return;
  const byThread = threadsById(threads);
  const waiting = jobs.filter(j => j.state === 'running' && waitingOnChecks(byThread.get(j.threadId), c.monitoringTimeoutMinutes));
  if (waiting.length >= c.maxValidating) return 'validation-cap';
}

export function busyProviders(jobs: Job[], threads: readonly RuntimeRun[], instances: Map<string, string>, timeout: number, limits: Config['concurrency'] = { claude: 1, codex: 1, antigravity: 1 }, planned = new Map<string, number>(), options: CycleOptions = {}): Set<string> {
  if (skips(options).has('providers')) return new Set();
  const counts = new Map(planned), byId = threadsById(threads);
  for (const job of jobs) {
    // Most rows are finished history; skip them before any thread lookup.
    const late = unconfirmedLaunchDismissed(job);
    if (finished(job) && !late) continue;
    const thread = byId.get(job.threadId);
    if (late ? !thread || !lateLaunchHasWork(thread, timeout) : !holdsSlot(job, thread, timeout)) continue;
    const instance = job.modelSelection?.instanceId ?? thread?.modelProviderId ?? 'claudeAgent';
    const driver = job.providerDriver ?? instances.get(instance) ?? (thread && instances.get(thread.providerInstanceId)) ?? ((SUPPORTED_DRIVERS as readonly string[]).includes(instance) ? instance : null);
    // Unknown ownership must be reconciled before any further automatic starts.
    if (!driver || !(SUPPORTED_DRIVERS as readonly string[]).includes(driver)) return new Set(SUPPORTED_DRIVERS);
    // A Stop request can fail or be applied after this snapshot. Fence additional starts until T3 shows the late work is gone.
    const limit = limits[providerKey(driver)];
    counts.set(driver, late ? Math.max(counts.get(driver) ?? 0, limit) : (counts.get(driver) ?? 0) + 1);
  }
  return new Set(SUPPORTED_DRIVERS.filter(driver => (counts.get(driver) ?? 0) >= limits[providerKey(driver)]));
}

// One occupancy snapshot serves every candidate in a synchronous selection. A new
// snapshot is taken after asynchronous work and again at the reservation boundary.
function labelCapacity(c: Config, jobs: Pick<Job, 'state' | 'threadId' | 'projectId' | 'labels'>[], threads: readonly RuntimeRun[]) {
  const byThread = threadsById(threads);
  const counts = new Map<string, Map<string, { running: number; full: number }>>();
  for (const job of jobs) {
    if (!counts.has(job.projectId)) counts.set(job.projectId, new Map());
    const project = counts.get(job.projectId)!, running = holdsSlot(job, byThread.get(job.threadId), c.monitoringTimeoutMinutes), full = !finished(job);
    for (const label of new Set(job.labels)) {
      const usage = project.get(label) ?? { running: 0, full: 0 };
      usage.running += Number(running); usage.full += Number(full); project.set(label, usage);
    }
  }
  return (ticket: { projectId: string; labels?: { name: string }[] }) => {
    const limits = c.projects.find(project => project.trackerProjectId === ticket.projectId)?.labelLimits ?? {};
    return ticket.labels?.map(label => label.name).find(name => {
      if (!(name in limits)) return false;
      const setting = limits[name], full = typeof setting !== 'number' && setting.mode === 'full';
      const held = counts.get(ticket.projectId)?.get(name)?.[full ? 'full' : 'running'] ?? 0;
      return held >= (typeof setting === 'number' ? setting : setting.limit);
    });
  };
}
// The first of a ticket's limited labels whose runs in its project already fill the limit.
export function fullLabel(c: Config, jobs: Pick<Job, 'state' | 'threadId' | 'projectId' | 'labels'>[], threads: readonly RuntimeRun[], ticket: { projectId: string; labels?: { name: string }[] }): string | undefined {
  return labelCapacity(c, jobs, threads)(ticket);
}

type ProviderStream = {
  driver: string; provider: string; reason: string; active: string[]; planned: string[];
  models: { id: string; name: string; reason: string }[];
  quota?: Awaited<ReturnType<typeof readModelQuota>>; quotaError?: string;
};

// Each provider's weekly reset under its config name: from the provider reading admission uses while that reading is
// current, else from the last published one. A launch's own quota read therefore decides whether a reset came early.
export function weeklyResets(c: Config, store: Store, runtime?: Pick<Runtime, 'peekProvider'>): Partial<Record<ProviderConfigKey, string>> {
  const resets: Partial<Record<ProviderConfigKey, string>> = Object.fromEntries((JSON.parse(store.get('streams') ?? '[]') as ProviderStream[]).filter(stream => providerMeta(stream.driver)).map(stream => [providerKey(stream.driver), stream.quota?.windows.find(w => w.name === 'weekly')?.resetsAt]));
  const read = new Set<string>();
  for (const preset of c.models) {
    const provider = runtime?.peekProvider?.(preset.model.instanceId);
    if (!provider || !providerMeta(provider.driver)) continue;
    const name = providerKey(provider.driver);
    if (read.has(name)) continue;
    // A stale or unusable reading leaves the published one; admission cannot start on it either.
    try { const reset = modelQuota(c, {}, preset.id, provider, false).windows.find(w => w.name === 'weekly')?.resetsAt; if (reset) { resets[name] = reset; read.add(name); } } catch { /* keep the published reading */ }
  }
  return resets;
}

// Admission and quota refreshes share publication ownership, independently per provider.
function streamUpdate(store: Store, key: string, drivers: readonly string[] = SUPPORTED_DRIVERS) {
  const revisions = new Map(drivers.map(id => {
    const name = `${key}Revision:${id}`, revision = Number(store.get(name) ?? 0) + 1;
    store.set(name, String(revision)); return [id, revision] as const;
  }));
  return <T extends { driver: string }>(streams: T[]) => {
    const previous = JSON.parse(store.get(key) ?? '[]') as T[];
    const rows = new Map(previous.map(row => [row.driver, row]));
    for (const stream of streams) if (!rows.has(stream.driver) || revisions.get(stream.driver) === Number(store.get(`${key}Revision:${stream.driver}`))) rows.set(stream.driver, stream);
    store.set(key, JSON.stringify([...rows.values()]));
  };
}

const needsDifficulty = (held: Skipped) => held.code === 'difficulty-missing' || held.code === 'difficulty-conflict';

const returnDecision = (result: Decision) => result;
export function dispatchPreview(result: Decision, ticket?: string): Decision {
  const { planId: _planId, ...details } = result;
  const key = typeof result.ticket === 'string' ? result.ticket : ticket?.trim().toUpperCase();
  const wouldStart = result.wouldStart ?? (key && result.reason === 'would-dispatch' ? [key] : []);
  const wouldWait = result.wouldWait ?? (key && result.reason !== 'would-dispatch' ? [key] : []);
  return { ...details, dryRun: true, wouldStart, wouldWait };
}

const planDispatch = { cycle, dispatchOne, dispatchModels, busyProviders, dispatchPreview };
export type PlanDispatch = typeof planDispatch;
const { chainResponse, beginPlan, startEpic, runPlans } = createPlanRunner(planDispatch);
export { runPlans };

export async function cycle(c: Config, store: Store, options: CycleOptions = {}, clients: Clients = {}): Promise<Decision> {
  if (options.provider && (!options.manual || options.model && options.model !== 'auto')) throw new Error('A provider choice requires manual automatic model selection');
  if (options.upstream && (!options.manual || !githubRepoPattern.test(options.upstream) || options.ticket || options.chain)) throw new Error('An upstream review requires a specific manual repository and no ticket options');
  if (options.epic && (!options.manual || options.ticket || options.chain || options.upstream)) throw new Error('An Epic start requires a manual request and no ticket, chain or upstream options');
  const preview = options.manual && options.dryRun;
  clients = { ...clients, decide: preview ? returnDecision : clients.decide ?? store.decisionRecorder({ workKind: clients.workKind ?? 'tickets', providerDriver: clients.providerDriver, manual: options.manual }) };
  if (options.reconcile && (!options.manual || options.ticket || options.chain || options.upstream || options.epic)) throw new Error('A reconcile run requires a manual request for one ticket and no other target');
  if (options.answer) {
    if (!options.manual || !options.ticket || !options.requestId || options.chain || options.upstream || options.epic || options.reconcile || options.agent || options.dryRun || options.doctor) throw new Error("Only the owner's start of one named ticket can answer its hold");
    options = { ...options, answer: holdAnswerSchema.parse(options.answer) };
  }
  // The owner starts every reconcile by hand, so it overrides every limit and starts at once; only a spent allowance refuses it.
  if (options.reconcile) options = { ...options, overrideLimits: true };
  // A held reconcile is refused, never queued: the queue would start whichever other ticket is ready.
  if (preview) return dispatchPreview(await cycleNow(c, store, options, clients), options.ticket);
  if (!options.manual || options.upstream || options.epic || options.reconcile || options.chain || options.doctor) return cycleNow(c, store, options, clients);
  const run = async () => {
    const answered = options.answer && await answerHold(c, store, options, clients);
    if (answered && 'refusal' in answered) return answered.refusal;
    const result = await queueManual(c, store, options, clients);
    // The change just made can still arrive as an event during final validation, and an automatic start can already hold the ticket.
    if (!answered || !attempts(result).some(attempt => ['ticket-changed-before-dispatch', 'ticket-preparing'].includes(attempt.reason))) return result;
    await store.exclusive([`ticket:${answered.ticketId}`], async () => {});
    return queueManual(c, store, options, clients);
  };
  return options.ticket ? store.exclusive([`manual-ticket:${options.ticket.trim().toUpperCase()}`], run) : run();
}

// A provider narrows automatic selection. Only naming a preset opts into manual-only models.
function dispatchModels(c: Config, instances: Map<string, string>, { model, provider }: Pick<CycleOptions, 'model' | 'provider'>) {
  if (model && model !== 'auto') return c.models.filter(preset => preset.id === model);
  return c.models.filter(preset => preset.automatic && (!provider || instances.get(preset.model.instanceId) === provider));
}

// A start's decision with those of the models it tried.
const attempts = (result: Decision): Decision[] => [result, ...(result.dispatches as Decision[] | undefined ?? [])];

// Clears a named ticket's hold with the owner's answer. Everything the answer cannot settle is checked before Kanvil changes.
async function answerHold(c: Config, store: Store, options: CycleOptions, clients: Clients): Promise<{ refusal: Decision } | { ticketId: string }> {
  const key = options.ticket!.trim().toUpperCase(), answer = options.answer!, project = c.projects.find(p => key.startsWith(`${p.key}-`));
  if (!project) throw new Error('Ticket project is not configured in the Forge settings');
  const refuse = (reason: string, extra: Record<string, unknown>) => {
    const refusal = { reason, at: new Date().toISOString(), ticket: key, ...extra };
    clients.decide!(refusal); log('decision', refusal); return { refusal };
  };
  const runtime = clients.runtime ?? openRuntime(c), tracker = clients.tracker ?? openTracker(c);
  if (!clients.tracker) await tracker.connect();
  try {
    const task = await tracker.findTask(key, project.trackerProjectId), hold = automationHold(task);
    // A resumed request passed these checks before its first write.
    if (!answerByRequest(store, options.requestId!)) {
      if (!hold) return refuse('hold-changed', { message: `Nothing changed: ${key} is not on hold. Start it without an answer.` });
      const shown = answer.automationReady === undefined || answer.automationReady === task.automationReady && (answer.holdReason ?? null) === (task.holdReason ?? null);
      if (!shown) return refuse('hold-changed', { message: `Nothing changed: the hold on ${key} changed after you opened it. ${hold}` });
      if (task.holdReason && !answer.text) return refuse('answer-required', { message: `Nothing changed: answer the hold on ${key} first. ${hold}` });
      const { ready, skipped } = await inventory(c, tracker, (await runtime.snapshot()).runs, store.activeJobs(), store, key, { answered: true });
      if (!ready.length) return refuse('no-eligible-ticket', { skipped, message: 'Nothing changed: the answer does not settle what else holds this ticket.' });
      const preset = options.model && options.model !== 'auto' ? c.models.find(p => p.id === options.model) : undefined;
      if (options.model && options.model !== 'auto' && !preset) throw new Error('Unknown model; select a configured model');
      if (preset && !acceptsDifficulty(preset, ready[0])) return refuse('difficulty-limit', { message: `Nothing changed: ${preset.name} does not take ${ready[0].difficulty} tickets.` });
    }
    await clearHold(store, tracker, task, options.requestId!, answer.text);
    return { ticketId: task.id };
  } finally { if (!clients.tracker) await tracker.close(); }
}

async function queueManual(c: Config, store: Store, options: CycleOptions, clients: Clients): Promise<Decision> {
  const queued = (plan: Plan): Decision => {
    const result = { reason: 'plan-started', at: new Date().toISOString(), ticket: plan.target!.key, planId: plan.id, plan, message: `${plan.target!.key} queued: ${plan.target!.note ?? 'waiting for run limits'}` };
    clients.decide!(result); log('decision', result); return result;
  };
  const existing = options.ticket && queuedPlan(store, options.ticket.trim().toUpperCase());
  if (existing) {
    const overrides = skips(options);
    const queuedOverrides = skips({ manual: true, overrideLimits: existing.overrideLimits });
    const limitsChanged = options.overrideLimits !== undefined
      && (overrides.size !== queuedOverrides.size || [...queuedOverrides].some(limit => !overrides.has(limit)));
    const choicesChanged = limitsChanged
      || options.model !== undefined && options.model !== existing.model
      || options.provider !== undefined && options.provider !== existing.provider;
    if (!choicesChanged) return queued(existing);
    await store.exclusive([`ticket:${existing.target!.id}`], async () => {
      if (store.plan(existing.id)?.state === 'active') cancelPlan(store, existing.id);
    });
  }
  const result = await cycleNow(c, store, options, clients);
  const outcomes = attempts(result);
  const hold = outcomes.find(outcome => limitHold(outcome.reason) || outcome.reason === 'no-ready-model' && (outcome.streams as { reason: string; models: { reason: string }[] }[] | undefined)?.some(stream => limitHold(stream.reason) || stream.models.some(model => limitHold(model.reason))));
  if (readContext()?.launched || outcomes.some(outcome => outcome.reason === 'dispatched') || !hold) return result;
  const runtime = clients.runtime ?? openRuntime(c), tracker = clients.tracker ?? openTracker(c);
  if (!clients.tracker) await tracker.connect();
  try {
    const [shell, providers] = await readAll([runtime.snapshot(), runtime.providers()]);
    const instances = new Map(providers.map(provider => [provider.instanceId, provider.driver]));
    const inventoryNow = await inventory(c, tracker, shell.runs, store.activeJobs(), store, options.ticket?.trim().toUpperCase());
    const models = dispatchModels(c, instances, options);
    // Provider capacity can refuse before quota is read; only existing hard allowance may become queued intent.
    const compatible = models.filter(model => inventoryNow.ready.some(ticket => acceptsDifficulty(model, ticket)));
    const quotas = (await readAll([...Map.groupBy(compatible, model => model.model.instanceId).values()].map(models => readModelQuotas(runtime, c, store.instanceReservations(models[0].model.instanceId), models.map(model => model.id))))).flat();
    const allowance = new Set(quotas.filter(result => result.quota?.hasAllowance).map(result => result.id));
    const candidate = selectTicket(inventoryNow.ready.filter(ticket => models.some(model => allowance.has(model.id) && acceptsDifficulty(model, ticket))), store.get('lastProject'), c.projects.filter(project => project.enabled).map(project => project.trackerProjectId));
    if (!candidate) return result;
    const task = await tracker.task(candidate.id), target = await taskReader(c, tracker).node(task);
    const prior = queuedPlan(store, target.key);
    if (prior) return queued(prior);
    // Recheck ownership after the reads, then save without yielding to another admission.
    if (store.isLocked(`ticket:${target.id}`) || taskOwners(store.activeJobs()).has(target.id) || automationHold(task)) return result;
    setNote(target, decisionHold(hold));
    const { plan } = await beginPlan(c, store, runtime, tracker, instances, shell.runs, options, skips(options), { target, tickets: [], queued: true }, clients.currentConfig, clients.decide);
    return queued(plan);
  } finally { if (!clients.tracker) await tracker.close(); }
}

async function cycleNow(c: Config, store: Store, options: CycleOptions, clients: Clients): Promise<Decision> {
  if (clients.github) setGitHubClient(store, clients.github);
  if (options.manual && !options.epic && options.model && options.model !== 'auto') return dispatchOne(c, store, options, undefined, clients);
  if (!options.manual && options.model && options.model !== 'auto') throw new Error('Explicit models require manual dispatch');
  const preview = options.manual && options.dryRun;
  const decision = (reason: string, extra: Record<string, unknown> = {}) => {
    const result = { reason, at: new Date().toISOString(), ...extra };
    clients.decide!(result);
    if (!preview) log('decision', result);
    return result;
  };
  const skip = skips(options);
  const runtime = clients.runtime ?? openRuntime(c), tracker = clients.tracker ?? openTracker(c), ownsTracker = !clients.tracker;
  const publishStreams = preview ? undefined : streamUpdate(store, clients.workKind === 'upstream' ? 'upstreamStreams' : 'streams', clients.providerDriver ? [clients.providerDriver] : undefined);
  let [shell, providers] = await backgroundRead(() => { return readAll([runtime.snapshot(), runtime.providers()]); });
  await backgroundCheckpoint();
  const instances = new Map(providers.map(p => [p.instanceId, p.driver]));
  if (ownsTracker) await tracker.connect();
  try {
    if (options.epic) return await startEpic(c, store, runtime, tracker, instances, shell.runs, options, skip, decision, clients.currentConfig, clients.decide);
    if (!options.manual && !clients.deferReconcile) await reconcile(c, store, runtime, tracker, shell.runs, !options.dryRun && !options.doctor, !clients.deferCleanup);
    // Chains the user started run whether or not automation is on; they take their slots first.
    if (!options.manual && !options.doctor && !options.dryRun && (!clients.workKind || clients.workKind === 'chains')) {
      const dispatches = await runPlans(c, store, runtime, tracker, instances, shell.runs, undefined, clients.providerDriver, clients.currentConfig, clients.decide);
      if (clients.workKind === 'chains') return decision(dispatches.some(result => result.reason === 'dispatched') ? 'dispatched' : 'plans-checked', { dispatches });
    }
    const jobs = store.jobSummaries('capacity');
    const busy = busyProviders(jobs, shell.runs, instances, c.monitoringTimeoutMinutes, c.concurrency, undefined, options);
    const streams: ProviderStream[] = PROVIDERS.map(({ driver, concurrency, name }) => ({
      driver, provider: name,
      reason: busy.has(driver) ? c.concurrency[concurrency] === 0 ? 'provider-disabled' : 'provider-running' : 'no-eligible-model',
      active: jobs.filter(j => ['running', 'dispatching'].includes(j.state) && (j.providerDriver ?? instances.get(j.modelSelection?.instanceId ?? 'claudeAgent')) === driver).map(jobLabel),
      planned: [], models: [],
    }));
    const saveStreams = () => publishStreams?.(streams);
    const readyModels: { preset: Config['models'][number]; driver: string }[] = [];
    // Blocked only by provider idle time: reviews may still use these, ticket and discovery work may not.
    const idleModels: typeof readyModels = [];
    const activityCache = new Map<string, Awaited<ReturnType<typeof personalActivity>>>();
    for (const preset of dispatchModels(c, instances, options)) {
      const driver = instances.get(preset.model.instanceId);
      if (clients.providerDriver && driver !== clients.providerDriver) continue;
      await backgroundCheckpoint();
      const stream = streams.find(s => s.driver === driver);
      if (!stream || busy.has(driver!)) continue;
      if (authHeld(store, stream.driver, preset.model.instanceId)) {
        stream.models.push({ id: preset.id, name: preset.name, reason: 'provider-auth-expired' });
        if (stream.reason !== 'ready') stream.reason = 'provider-auth-expired';
        continue;
      }
      let reason = 'ready';
      try {
        const quota = await backgroundRead(() => readModelQuota(runtime, c, store.instanceReservations(preset.model.instanceId), preset.id, !!options.manual));
        stream.quota ??= quota;
        const manualCodex = options.manual && driver === 'codex';
        if (!quota.hasAllowance) reason = 'quota-exhausted';
        else if (!quota.allowed && (manualCodex || !skip.has('reserve'))) reason = 'quota-budget';
        else if (!options.upstream && !manualCodex && !skip.has('idle')) {
          // An unreadable activity state holds ticket work back but, like idle time, never a review.
          try {
            if (!activityCache.has(driver!)) activityCache.set(driver!, await personalActivity(runtime, shell.runs, jobs, store, c.monitoringTimeoutMinutes, driver, instances, !preview));
            if (idleBlocked(c, activityCache.get(driver!)!)) reason = 'waiting-for-idle';
          } catch (error) { reason = safeError(error); idleModels.push({ preset, driver: driver! }); }
        }
        if (reason === 'ready') { readyModels.push({ preset, driver: driver! }); stream.quota = quota; }
        else if (reason === 'waiting-for-idle') idleModels.push({ preset, driver: driver! });
      } catch (error) { reason = safeError(error); }
      stream.models.push({ id: preset.id, name: preset.name, reason });
      if (stream.reason !== 'ready') stream.reason = reason;
    }
    // A provider with no automatic model, or none free, still shows its allowance.
    for (const stream of streams.filter(s => !s.quota && (!clients.providerDriver || s.driver === clients.providerDriver))) {
      await backgroundCheckpoint();
      const preset = c.models.find(p => instances.get(p.model.instanceId) === stream.driver);
      if (!preset) { stream.quotaError = 'No model is configured for this provider'; continue; }
      try { stream.quota = await backgroundRead(() => readModelQuota(runtime, c, store.instanceReservations(preset.model.instanceId), preset.id)); }
      catch (error) { stream.quotaError = safeError(error); }
    }
    // The queue is read on every pass, paused or not, so the page always shows what would start next.
    const reviewsOn = clients.workKind !== 'tickets' && (!!options.upstream || !!options.reconcile || !!c.upstream?.enabled), repairsOn = clients.workKind !== 'tickets' && !options.manual && !!c.repair.enabled, ticketsOn = clients.workKind !== 'upstream' && !options.upstream && !options.reconcile && (c.enabled || !!options.manual || !!options.doctor);
    // While tickets are paused the read is for display only, so a Kanvil failure must not hold up reviews.
    await backgroundCheckpoint();
    let queue: Queue = { ready: [], skipped: [], selected: undefined }, queueRead = true;
    try {
      if (!options.upstream && !options.reconcile && clients.workKind !== 'upstream' && (ticketsOn || !clients.workKind)) {
        const hints = clients.backgroundInventory && !options.ticket && !options.doctor ? preparedInventory(c, store, jobs) : undefined;
        queue = hints ?? await inventory(c, tracker, shell.runs, jobs, store, options.ticket?.trim().toUpperCase(), { persist: !preview });
      }
    }
    catch (error) { if (ticketsOn) throw error; queueRead = false; log('queue-read-failed', { message: safeError(error) }); }
    if (options.manual && options.ticket && !queue.ready.length) {
      const chained = await chainResponse(c, store, runtime, tracker, instances, shell.runs, options, queue, skip, decision, clients.currentConfig, clients.decide);
      if (chained) return chained;
    }
    await backgroundCheckpoint();
    // The service inventory lane owns this catalogue. Other lanes may read a scoped
    // or empty queue; publishing those would hide ready tickets from manual starts.
    if (!preview && !clients.backgroundInventory && !options.ticket && !options.upstream && queueRead) await publishQueue(c, store, tracker, shell.runs, jobs, queue);
    // Fully paused: provider status, quota, and the queue stay fresh, nothing is dispatched. With only reviews on, only reviews dispatch.
    if (!ticketsOn && !reviewsOn && !repairsOn) { saveStreams(); return decision('disabled', { streams, eligible: queue.ready.length }); }
    // Repairs and upstream reviews are bounded and time-sensitive, so they go ahead of ticket work; a red base branch goes first.
    const refreshSources = !clients.workKind && !options.dryRun && !options.doctor;
    const cleanupRun = options.reconcile ? await pendingReconcile(c, store, tracker, shell.runs, jobs, options.reconcile, !preview) : undefined;
    if (cleanupRun && 'reason' in cleanupRun) return decision(cleanupRun.reason, { message: cleanupRun.message });
    const reviews = cleanupRun ? [cleanupRun] : options.upstream ? (await pendingReviews(c, store, store.jobSummaries('upstream'), Date.now(), false)).filter(r => r.upstream?.repo === options.upstream!.toLowerCase()) : [
      ...options.manual || (!repairsOn && !options.doctor) ? [] : await pendingRepairs(c, store, store.jobSummaries('repair'), Date.now(), refreshSources),
      ...options.manual || (!reviewsOn && !options.doctor) ? [] : await pendingReviews(c, store, store.jobSummaries('upstream'), Date.now(), refreshSources),
    ];
    if (options.upstream && !reviews.length) return decision('upstream-not-due', { message: 'This repository has no review due. Refresh its status before trying again.' });
    let candidates = ticketsOn ? [...queue.ready] : [];
    if (options.manual && options.ticket && candidates.some(ticket => store.isLocked(`ticket:${ticket.id}`))) return decision('ticket-preparing', { ticket: options.ticket, message: 'Another request is already preparing this ticket.' });
    const skipped = queue.skipped;
    const guard = !options.manual && candidates.length && readyModels.length ? overlapGuard(c, tracker) : undefined;
    const projects = new Set(guard ? candidates.filter(t => t.paths?.length).map(t => t.projectId) : []);
    const occupied = guard && projects.size ? [...(await backgroundRead(() => guard.read(store.activeJobs(), shell.runs, projects))).values()] : [];
    const results: Record<string, any>[] = [];
    const claimedProjects = new Set<string>();
    const planned = new Map<string, number>();
    let planningLastProject = store.get('lastProject');
    // Dry runs record nothing, so their would-be runs count against label limits here.
    const started = new Map<Candidate, Pick<Job, 'state' | 'threadId' | 'projectId' | 'labels'> & { index: ReturnType<typeof pathIndex> }>();
    const labelAvailability = () => {
      if (skip.has('labels')) return (_ticket: Candidate) => true;
      const full = labelCapacity(c, [...store.activeJobs(), ...preparingLabels(store), ...started.values()], shell.runs);
      return (ticket: Candidate) => !full(ticket);
    };
    // CLI callers hold Store.claim across this entire pass; each durable task claim precedes its RPC.
    const free = (m: { driver: string }) => !busy.has(m.driver);
    const launches: Promise<Decision>[] = [];
    const pick = (models: typeof readyModels, unavailable: Set<string>) => {
      if (guard && (occupied.length || started.size)) {
        const work = [...occupied, ...Array.from(started.values(), row => row.index)];
        candidates = candidates.filter(ticket => !guard.defer(ticket, work));
      }
      const labelOpen = labelAvailability();
      return selectAssignment(candidates.filter(ticket => labelOpen(ticket) && !store.isLocked(`ticket:${ticket.id}`)), models, unavailable, planningLastProject, c.projects.filter(p => p.enabled).map(p => p.trackerProjectId));
    };
    while (readyModels.some(free) || (reviews.length && idleModels.some(free))) {
      if (options.manual) await backgroundCheckpoint();
      const review = reviews[0];
      let assignment = review ? undefined : pick(readyModels, busy);
      const discovery = ticketsOn && !review && !options.manual && !queue.ready.length && !skipped.some(needsDifficulty);
      const selected = assignment ?? (review ? readyModels.find(free) ?? idleModels.find(free) : discovery ? readyModels.find(free) : undefined);
      if (!selected) break;
      const skipProjects = new Set(claimedProjects);
      if (discovery) {
        const target = c.projects.filter(project => discoveryAvailable(project, jobs, store, skipProjects))
          .toSorted((a, b) => Number(store.get(`discoveryLast:${a.trackerProjectId}`) ?? 0) - Number(store.get(`discoveryLast:${b.trackerProjectId}`) ?? 0))[0];
        if (!target) break;
        claimedProjects.add(target.trackerProjectId);
      }
      const stream = streams.find(s => s.driver === selected.driver)!;
      const attempt = async (): Promise<Decision> => {
        const scoped: Queue = { ready: assignment ? [assignment.ticket] : [], skipped: queue.skipped, selected: undefined };
        try {
          const result = await dispatchOne(c, store, { ...options, doctor: false, dryRun: options.dryRun || options.doctor, auto: true, model: selected.preset.id, ticket: assignment?.ticket.key }, { driver: selected.driver, instanceDrivers: instances, skipProjects, inspect: options.doctor, review, shell, guard, queue: scoped, runtime, tracker, currentConfig: clients.currentConfig, unnamed: !options.ticket }, clients);
          stream.reason = result.reason;
          if ('quota' in result) stream.quota = result.quota as typeof stream.quota;
          if (result.reason === 'dispatched' || result.reason === 'would-dispatch') (result.reason === 'dispatched' ? stream.active : stream.planned).push(assignment?.ticket.key ?? jobLabel({ ticketKey: review?.reconcile?.ticketKey ?? null, upstream: review?.upstream, repair: review?.repair }));
          // A changed selection lets an unnamed manual start try the next ticket on the same model; a review has no next ticket.
          else if (!(options.manual && !options.ticket && !review && selectionChanged(result.reason))) for (const list of [readyModels, idleModels]) {
            const index = list.findIndex(model => model.preset.id === selected.preset.id);
            if (index >= 0) list.splice(index, 1);
          }
          return result;
        } catch (error) {
          if (options.manual) throw error;
          stream.reason = safeError(error);
          return { reason: 'error', at: new Date().toISOString(), driver: selected.driver, message: stream.reason };
        }
      };
      const reserve = (ticket: Candidate) => {
        started.set(ticket, { state: 'running', threadId: '', projectId: ticket.projectId, labels: (ticket.labels ?? []).map(label => label.name),
          index: pathIndex(ticket.key, ticket.projectId, ticket.paths ?? []) });
        planningLastProject = ticket.projectId;
        candidates.splice(candidates.indexOf(ticket), 1);
      };
      const execute = () => {
        const run = async () => {
          if (!assignment) return attempt();
          for (;;) {
            const result = await store.exclusive([`ticket:${assignment.ticket.id}`], attempt);
            // A prepared row may predate a path edit or a reservation in another provider lane.
            if (result.reason !== 'overlapping-active-work') return result;
            started.delete(assignment.ticket);
            assignment = pick([selected], new Set());
            if (!assignment) return result;
            reserve(assignment.ticket);
          }
        };
        return options.manual ? run() : independentOperation(run);
      };
      if (options.manual) {
        const result = await execute(); results.push(result);
        if (result.reason === 'dispatched' || result.reason === 'would-dispatch') return result;
        if (assignment && selectionChanged(result.reason)) candidates.splice(candidates.indexOf(assignment.ticket), 1);
        continue;
      } else {
        // Plan the bounded batch without yielding; durable admissions still recheck every shared limit.
        planned.set(selected.driver, (planned.get(selected.driver) ?? 0) + 1);
        if (assignment) reserve(assignment.ticket);
        for (const driver of busyProviders(jobs, shell.runs, instances, c.monitoringTimeoutMinutes, c.concurrency, planned)) busy.add(driver);
        launches.push(execute());
      }
      if (review) reviews.shift();
    }
    results.push(...await readAll(launches));
    const labelOpen = labelAvailability();
    const allDeferred = guard?.skipped.length === queue.ready.length && queue.ready.length > 0;
    for (const stream of streams) if (stream.reason === 'ready') stream.reason = allDeferred ? 'overlapping-active-work' : candidates.length && !candidates.some(labelOpen) ? 'label-limit' : queue.ready.length ? 'difficulty-limit' : skipped.some(needsDifficulty) ? 'needs-classification' : 'no-eligible-ticket';
    const reason = options.doctor ? 'doctor' : results.some(r => r.reason === 'dispatched') ? 'dispatched'
      : results.some(r => r.reason === 'would-dispatch') ? 'would-dispatch'
      : options.upstream || options.reconcile ? results.at(-1)?.reason ?? 'no-eligible-model' : options.manual ? candidates.length && !candidates.some(labelOpen) ? 'label-limit' : 'no-eligible-ticket' : !ticketsOn ? results.at(-1)?.reason ?? 'disabled' : streams.every(s => s.reason === 'provider-running') ? 'autonomous-job-running' : 'watching-streams';
    saveStreams();
    // Verify both review modes for each configured provider, independent of queue state.
    const triageSandbox = options.doctor && c.triage ? await triageDoctor(c, runtime) : undefined;
    if (options.manual && (queue.ready.length || options.reconcile) && !readyModels.length && !results.length) return decision('no-ready-model', { streams, eligible: queue.ready.length, message: 'No configured model is ready. ' + streams.flatMap(stream => stream.models.length ? stream.models.map(model => `${model.name}: ${model.reason}`) : [`${stream.provider}: ${stream.reason === 'provider-disabled' ? 'provider limit is Off' : stream.reason === 'provider-running' ? 'provider limit is full' : 'no automatic model configured'}`]).join('; ') });
    // A named review or reconcile ends on its own attempt, so its refusal keeps that attempt's explanation.
    const named = (options.upstream || options.reconcile) && results.at(-1)?.message ? { message: results.at(-1)!.message } : {};
    return decision(reason, { streams, dispatches: results, skipped: [...skipped, ...guard?.skipped ?? []], eligible: queue.ready.length, ...named, ...triageSandbox ? { triageSandbox } : {} });
  } finally { if (ownsTracker) await tracker.close(); }
}

function discoveryAvailable(project: Project, jobs: Job[], store: Store, skipProjects = new Set<string>()) {
  return project.enabled && !skipProjects.has(project.trackerProjectId) && !jobs.some(job => job.projectId === project.trackerProjectId && job.kind === 'discovery' && !['complete', 'dismissed'].includes(job.state)) && Number(store.get(`discoveryAfter:${project.trackerProjectId}`) ?? 0) <= Date.now();
}

// A reconcile starts only for an identified ticket the queue refuses, and never beside another open run for it.
async function pendingReconcile(c: Config, store: Store, tracker: Tracker, threads: readonly RuntimeRun[], jobs: Job[], key: string, persist: boolean): Promise<PendingReview | { reason: string; message: string }> {
  const ticketKey = key.trim().toUpperCase(), project = c.projects.find(p => ticketKey.startsWith(`${p.key}-`));
  if (!ticketKeyPattern.test(ticketKey) || !project) throw new Error('Ticket project is not configured in the Forge settings');
  if (jobs.some(job => job.ticketKey === ticketKey && !['complete', 'dismissed'].includes(job.state))) return { reason: 'reconcile-running', message: `${ticketKey} already has an open run.` };
  const held = (await inventory(c, tracker, threads, jobs, store, ticketKey, { persist })).skipped.find(s => s.key === ticketKey);
  if (!held?.id) return { reason: 'reconcile-not-needed', message: held?.reason ?? `${ticketKey} can start normally.` };
  const task = held.ticket ?? await tracker.task(held.id, project.trackerProjectId);
  const evidence = held.evidence ?? { threads: [], refs: [], openPR: false };
  return { project, reconcile: { taskId: held.id, ticketKey, title: task.title ?? '', labels: (task.labels ?? []).map(label => label.name), reason: held.reason, ...evidence, ...(held.conflict ? {} : { investigateState: true }) } };
}

const selectionChanged = (reason: string) => ['ticket-changed-before-dispatch', 'ticket-order-or-eligibility-changed', 'ticket-preparing', 'no-eligible-ticket', 'label-limit'].includes(reason);

// The T3 thread group a run joins: its project's, or for a running Epic's ticket, that Epic's in the project.
// Ids derive from the project and Epic, so every later run lands in the same group.
function threadGroup(project: Pick<Project, 'name' | 'trackerProjectId'>, epic?: Pick<Epic, 'id'>) {
  const id = (key: string) => 'factory-' + createHash('sha256').update(key).digest('hex').slice(0, 32);
  return epic ? { id: id(`epic:${epic.id}:${project.trackerProjectId}`), name: `Epic: ${project.name} ${epic.id.slice(0, 8)}`.slice(0, 80).trim() }
    : { id: id(`project:${project.trackerProjectId}`), name: project.name.slice(0, 80).trim() };
}

async function dispatchOne(c: Config, store: Store, options: CycleOptions, plan?: { driver: string; instanceDrivers: Map<string, string>; skipProjects: Set<string>; inspect?: boolean; review?: PendingReview; shell?: RuntimeSnapshot; guard?: ReturnType<typeof overlapGuard>; queue?: Queue; runtime?: Runtime; tracker?: Tracker; currentConfig?: () => Config; unnamed?: boolean }, clients: Clients = {}, activePlanId?: string, previewPlan?: { epic: boolean; jobs: Parameters<typeof fullLabel>[1] }): Promise<Decision> {
  const preview = options.manual && options.dryRun;
  const recordDecision = clients.decide ?? store.decisionRecorder({ workKind: clients.workKind ?? 'tickets', providerDriver: clients.providerDriver, manual: options.manual && !options.continuation });
  const preset = options.model && options.model !== 'auto' ? c.models.find(p => p.id === options.model) : undefined;
  if (options.model && options.model !== 'auto' && !preset) throw new Error('Unknown model; select a configured model');
  if (!preset) throw new Error('Select a configured model');
  if (!options.manual && !plan) throw new Error('Automatic work requires a provider plan');
  const skip = skips(options);
  const ticketKey = options.ticket?.trim().toUpperCase();
  if (ticketKey && ((!options.manual && !plan) || !ticketKeyPattern.test(ticketKey))) throw new Error('Enter a ticket key such as APP-123');
  if (ticketKey && !c.projects.some(p => ticketKey.startsWith(`${p.key}-`))) throw new Error('Ticket project is not configured in the Forge settings');
  const decision = (reason: string, extra: Record<string, unknown> = {}) => {
    const result = { reason, at: new Date().toISOString(), ...extra };
    recordDecision(result);
    if (!preview) log('decision', result);
    return result;
  };
  if (!c.enabled && !options.doctor && !options.manual && !plan?.inspect && !(plan?.review && (plan.review.repair ? c.repair.enabled : c.upstream?.enabled))) return decision('disabled');
  const runtime = plan?.runtime ?? clients.runtime ?? openRuntime(c);
  const [shell, instances] = await readAll([
    plan?.shell ?? runtime.snapshot(),
    plan?.instanceDrivers ?? runtime.providers().then(ps => new Map(ps.map(p => [p.instanceId, p.driver]))),
  ]);
  for (const p of c.projects.filter(p => p.enabled || ticketKey?.startsWith(`${p.key}-`))) {
    const live = shell.projects.find(x => x.id === p.runtimeProjectId);
    if (!live || live.workspaceRoot !== p.repoPath) throw new Error(`T3 project mapping mismatch for ${p.name}`);
  }
  const tracker = plan?.tracker ?? clients.tracker ?? openTracker(c), ownsTracker = !(plan?.tracker ?? clients.tracker);
  if (ownsTracker) await tracker.connect();
  let prepared: Awaited<ReturnType<Runtime['prepareRun']>> | undefined, releaseTicket: (() => void) | undefined, clearPreparation: (() => void) | undefined;
  try {
    if (!plan && !options.manual && !clients.deferReconcile) await reconcile(c, store, runtime, tracker, shell.runs, !options.dryRun && !options.doctor, !clients.deferCleanup);
    const jobs = store.jobSummaries('capacity');
    const running = jobs.filter(j => ['running', 'dispatching'].includes(j.state));
    const parked = jobs.filter(j => j.state === 'waiting');
    const planDismissed = new Set(activePlanId ? store.plan(activePlanId)?.dismissed : undefined);
    const driver = plan?.driver ?? instances.get(preset.model.instanceId);
    // A direct owner start with an explicit preset still uses its ordinary live provider checks.
    const automatic = !options.manual || options.auto || options.agent || options.continuation || activePlanId || previewPlan;
    const authBlocked = (driver: string) => automatic && authHeld(store, driver, preset.model.instanceId);
    if (driver && authBlocked(driver)) return decision('provider-auth-expired', { driver });
    const queued = ticketKey && queuedPlan(store, ticketKey);
    if (queued && queued.id !== activePlanId) return decision('ticket-queued', { ticket: ticketKey, planId: queued.id, message: 'Ticket has a queued run. Cancel it before starting with different choices.' });
    const providerBusy = driver && busyProviders(jobs, shell.runs, instances, c.monitoringTimeoutMinutes, c.concurrency, undefined, options).has(driver);
    const providerHold = () => decision(c.concurrency[providerKey(driver ?? 'claudeAgent')] === 0 ? 'provider-disabled' : 'provider-running', { driver });
    if (providerBusy && !ticketKey) return providerHold();
    const cleanupRun = !plan?.review && options.reconcile ? await pendingReconcile(c, store, tracker, shell.runs, jobs, options.reconcile, !preview) : undefined;
    if (cleanupRun && 'reason' in cleanupRun) return decision(cleanupRun.reason, { message: cleanupRun.message });
    const review = plan?.review ?? cleanupRun ?? (options.upstream ? (await pendingReviews(c, store, store.jobSummaries('upstream'), Date.now(), false)).find(r => r.upstream?.repo === options.upstream!.toLowerCase()) : undefined);
    if (options.upstream && !review) return decision('upstream-not-due', { message: 'This repository has no review due. Refresh its status before trying again.' });
    // A review needs no ticket queue, so ticket-only reads cannot block it.
    const queue = plan?.queue ?? (clients.backgroundInventory && options.manual && !ticketKey && !review && !options.doctor ? preparedInventory(c, store, jobs) : undefined) ?? (review && !plan?.inspect ? { ready: [], skipped: [], selected: undefined } as Queue : await inventory(c, tracker, shell.runs, jobs, store, ticketKey, { persist: !preview, ignoredDone: planDismissed }));
    const discovery = !ticketKey && !options.manual && !review;
    if (discovery && (queue.ready.length || queue.skipped.some(needsDifficulty))) return decision('ticket-work-takes-priority');
    queue.ready = queue.ready.filter(t => acceptsDifficulty(preset, t));
    // Label limits bind every start except a manual one, or a chain started as one, with them overridden.
    const labelGated = !skip.has('labels');
    if (labelGated && !ticketKey && !review) {
      const full = labelCapacity(c, [...jobs, ...preparingLabels(store)], shell.runs), open = queue.ready.filter(ticket => !full(ticket));
      if (queue.ready.length && !open.length) return decision('label-limit', { message: 'Every eligible ticket is waiting for a free label slot' });
      queue.ready = open;
    }
    if (!discovery && !review && !queue.ready.length) {
      const chained = options.manual && ticketKey ? await chainResponse(c, store, runtime, tracker, instances, shell.runs, options, queue, skip, decision, clients.currentConfig ?? plan?.currentConfig, recordDecision, !!activePlanId || !!previewPlan) : undefined;
      return chained ?? decision('no-eligible-ticket', { ticket: ticketKey, skipped: queue.skipped, message: 'Ticket must be classified, within the model difficulty limit, SF-ready, unblocked, and not already owned.' });
    }
    if (providerBusy) return providerHold();
    // A chain continuation is still user-authorized work, but it starts later and on its own, so only the chain's recorded overrides waive the automatic quota and idle policy.
    // An agent's request is not the owner's, so it keeps the automatic reserve and idle policy too.
    const manualPolicy = !!options.manual && !options.continuation && !options.agent;
    const reservations = () => store.instanceReservations(preset.model.instanceId);
    const readSelectedQuota = (refresh = false) => readModelQuota(runtime, c, reservations(), preset.id, manualPolicy, refresh);
    const quota = await readSelectedQuota();
    if (plan && quota.driver !== plan.driver || options.provider && quota.driver !== options.provider) return decision('provider-mapping-changed');
    const isManualCodex = manualPolicy && quota.provider === 'Codex';
    // The owner's own start on a model they named, with the reserve override, spends account credits past an
    // exhausted allowance. Auto selection keeps moving on to a model that still has allowance.
    const spendCredits = manualPolicy && !options.auto && !review && skip.has('reserve');
    // Reviews do not wait for idle time, so they never read (or fail on) personal activity.
    const readActivity = async (threads: readonly RuntimeRun[], owners: Job[]) => review || isManualCodex || skip.has('idle') ? { active: false, last: '', idleMinutes: Infinity }
      : personalActivity(runtime, threads, owners, store, c.monitoringTimeoutMinutes, quota.driver, instances, !preview);
    const activity = await readActivity(shell.runs, jobs);
    const waitLimit = waitingGate(c, jobs, shell.runs);
    const gate = !quota.hasAllowance && !spendCredits ? isManualCodex ? 'codex-quota-exhausted' : 'quota-exhausted'
      : !skip.has('reserve') && !quota.allowed ? discovery ? 'discovery-quota-reserve' : 'quota-reserve'
      : waitLimit ? waitLimit
      : !isManualCodex && !skip.has('idle') && activity.active ? 'personal-provider-running'
      : !isManualCodex && !skip.has('idle') && activity.idleMinutes < c.idleMinutes ? 'personal-provider-recently-active' : null;
    const reservePreparation = !!options.manual && !plan && !activePlanId && !previewPlan;
    const pickTicket = () => {
      releaseTicket?.(); releaseTicket = undefined; clearPreparation = undefined;
      const current = store.activeJobs(), owned = taskOwners(current);
      const full = labelGated && !ticketKey ? labelCapacity(c, [...current, ...preparingLabels(store)], shell.runs) : undefined;
      const candidates = queue.ready.filter(candidate => !owned.has(candidate.id) && (!reservePreparation || !store.isLocked(`ticket:${candidate.id}`)) && !full?.(candidate));
      const ticket = selectTicket(candidates, store.get('lastProject'), c.projects.filter(project => project.enabled).map(project => project.trackerProjectId));
      if (ticket && reservePreparation) {
        const release = store.tryLock(`ticket:${ticket.id}`); if (!release) return;
        const preparations = ticketPreparations.get(store) ?? new Map<string, Candidate>(); ticketPreparations.set(store, preparations); preparations.set(ticket.id, ticket);
        const clear = () => { if (preparations.get(ticket.id) === ticket) preparations.delete(ticket.id); };
        clearPreparation = clear; releaseTicket = () => { clear(); release(); };
      }
      return ticket;
    };
    queue.selected = review ? undefined : pickTicket();
    if (!review && !discovery && !queue.selected && queue.ready.length) return decision('ticket-preparing', { message: 'Other starts are preparing these tickets.' });
    if (options.doctor) return decision('doctor', { quota, activity, running: running.length, waiting: parked.length, gate: running.length ? 'autonomous-job-running' : gate, eligible: queue.ready.length, next: queue.selected, skipped: queue.skipped });
    if (gate) return decision(gate, { quota, activity, running: running.length, waiting: parked.length, ...(!quota.hasAllowance ? { message: 'The selected model has no allowance left. Choose another model or wait for its quota to reset.' } : {}) });

    let project: Project | undefined;
    if (review) project = review.project;
    else if (queue.selected) project = c.projects.find(p => p.trackerProjectId === queue.selected!.projectId);
    else {
      project = c.projects.filter(p => discoveryAvailable(p, jobs, store, plan?.skipProjects))
        .toSorted((a, b) => Number(store.get(`discoveryLast:${a.trackerProjectId}`) ?? 0) - Number(store.get(`discoveryLast:${b.trackerProjectId}`) ?? 0))[0];
    }
    if (!project) return decision('no-eligible-work', { skipped: queue.skipped });
    prepared = await runtime.prepareRun();
    for (;;) {
      const quotaGeneration = reservations(), streamingShell = !!runtime.peekSnapshot?.();
      const streamingQuota = runtime.provider && runtime.peekProvider?.(preset.model.instanceId);
      const trackerRevision = tracker.generations?.();
      // The ticket this run can deliver. People may follow it through a report linked to it or to a ticket merged into it.
      const subjectId = queue.selected?.id ?? review?.reconcile?.taskId;
      // Each final phase owns fresh snapshots; only independent reads overlap. Artifact cache writes stay after the reads.
      let { fresh, currentQuota, checked, currentActivity, artifacts, space, followed, paths, work } = await backgroundRead(async () => {
        const [fresh, currentQuota, checked, space, followed] = await readAll([
          runtime.snapshot(false, true),
          readSelectedQuota(true),
          (async () => {
            if (!queue.selected) return undefined;
            const reader = taskReader(c, tracker, { ignoredDone: planDismissed });
            const rootId = queue.selected.id, watched = new Set<string>([rootId]);
            const rules = dependencyRules(async id => { watched.add(id); return relationsSchema.parse(await tracker.relations(id, true, id === rootId, await reader.task(id))); }, async id => reader.done(await reader.task(id)));
            const [task, blockers, children, prs, refs] = await readAll([
              reader.task(queue.selected.id), rules.blockersOf(queue.selected.id), rules.openChildren(queue.selected.id), openPullRequests(project!, store, true), repositoryRefs(project!, store, true),
            ]);
            // Prepared rows can predate the setting or the ticket's membership, so an unnamed start judges the fresh ticket.
            const epics = (!options.ticket || plan?.unnamed) && c.holdEpicTicketsUntilStarted && task.epicId ? await epicCatalog(tracker, true).catch(() => undefined) : undefined;
            return { task, labels: task.labels ?? [], blockers, children, prs, refs, epics, projects: reader.projects, tickets: new Set([...watched, ...reader.ids]) };
          })(),
          // Read with the other final snapshots; the verdict below stays inside the synchronous admission checks.
          c.minFreeSpaceBytes ? availableBytes(project!.repoPath).then(bytes => ({ bytes }), (error: unknown) => ({ error })) : Promise.resolve(undefined),
          subjectId ? feedbackTarget(store, tracker, project!.trackerProjectId, subjectId) : Promise.resolve(false),
        ]);
        const owners = store.activeJobs();
        const paths = checked && plan?.guard ? sourcePaths(checked.task) : [];
        const [artifacts, currentActivity, work] = await readAll([
          checked && queue.selected ? ticketArtifacts(project!, queue.selected.key, checked.task.id, fresh.runs, owners, store, Promise.resolve(checked.prs), !preview) : Promise.resolve(undefined),
          readActivity(fresh.runs, owners),
          paths.length ? plan?.guard?.read(owners, fresh.runs, new Set([project!.trackerProjectId])) : undefined,
        ]);
        return { fresh, currentQuota, checked, artifacts, currentActivity, space, followed, paths, work };
      });
      const currentJobs = review?.upstream ? store.jobSummaries('capacity', 'upstream')
        : review?.repair ? store.jobSummaries('capacity', 'repair') : store.jobSummaries('capacity');
      const latestShell = runtime.peekSnapshot?.();
      if (streamingShell && !latestShell) continue; // Lost trust: read the authoritative fallback in a new pass.
      if (latestShell) {
        if (!latestShell.projects.some(live => live.id === project!.runtimeProjectId && live.workspaceRoot === project!.repoPath)) return decision('configuration-changed-before-dispatch', { message: 'The T3 project workspace changed during final validation.' });
        // An inactive-thread proof belongs to the snapshot that was checked. A
        // changed live thread must retain duplicate protection until revalidated.
        if (artifacts) for (const id of artifacts.inactiveThreads) {
          if (fresh.runs.find(thread => thread.id === id)?.revision() !== latestShell.runs.find(thread => thread.id === id)?.revision()) artifacts.inactiveThreads.delete(id);
        }
        fresh = latestShell;
      }
      // Another launch consumed this provider after our quota read began. Revalidate without blocking its worker.
      const latestReservations = reservations();
      if (!isDeepStrictEqual(latestReservations, quotaGeneration)) continue;
      const latestQuota = liveModelQuota(runtime, c, latestReservations, preset.id, manualPolicy);
      if (latestQuota) currentQuota = latestQuota;
      else if (streamingQuota) {
        // A forced probe can return before the stream catches up. Keep its fresh result only
        // when the stream still shows the same pre-reservation reading.
        const predatesReservation = Date.parse(streamingQuota.usageLimits?.checkedAt ?? '') <= (latestReservations.lastCreatedAt ?? 0);
        if (!predatesReservation || !isDeepStrictEqual(streamingQuota, runtime.peekProvider?.(preset.model.instanceId))) continue;
      }
      const selected = queue.selected, selectionProject = project;
      // A different provider or a manual launch may have reserved work during the reads.
      const active = work && currentJobs.filter(job => !finished(job) && job.projectId === selectionProject.trackerProjectId);
      if (work && active?.some(job => !work.has(job.id))) continue;
      const refusal = selected && (() => {
        const readinessOk = checked?.task.readiness?.ready === true
          || (planDismissed.size > 0 && !!checked?.task.readiness?.reasons.length && checked.task.readiness.reasons.every(r => r.code === 'dependency' && !!r.ticketId && planDismissed.has(r.ticketId)));
        if (!checked || checked.task.projectId !== selectionProject.trackerProjectId || `${selectionProject.key}-${checked.task.number}` !== selected.key || !selectionProject.readyStatuses.includes(checked.task.status) || taskHold(checked.task) || !readinessOk) return { reason: 'ticket-changed-before-dispatch' };
        // An Epic can also start after this pass read the queue. Its choices win over unnamed selection.
        const heldForEpic = (!options.ticket || plan?.unnamed) && epicHold(c, store, checked.epics)(checked.task);
        if (heldForEpic) return { reason: 'ticket-changed-before-dispatch', message: heldForEpic.reason };
        const { task, blockers, children } = checked, key = selected.key;
        let difficulty: Candidate['difficulty'];
        try { difficulty = taskDifficulty(task); } catch { difficulty = undefined; }
        if (difficulty !== selected.difficulty || !acceptsDifficulty(preset, { ...selected, difficulty })) return { reason: 'ticket-changed-before-dispatch', message: "The ticket's difficulty changed." };
        if (blockers === 'cycle' || blockers.length || children.length) return { reason: 'ticket-changed-before-dispatch', message: 'The ticket gained a blocker or an unfinished child.' };
        if (!artifacts || artifacts.openPR || branchConflict(key, checked.refs, artifacts.branches) || currentJobs.some(job => job.taskId === task.id && !['complete', 'dismissed'].includes(job.state)) || threadsReferencingTicket(fresh.runs, selectionProject.runtimeProjectId, key).some(thread => !artifacts.inactiveThreads.has(thread.id))) return { reason: 'ticket-order-or-eligibility-changed' };
        if (tracker.realtime && (!tracker.projectSynchronized!(selectionProject.trackerProjectId) || !tracker.unchanged!(trackerRevision!, checked.projects, checked.tickets))) return { reason: 'ticket-changed-before-dispatch', message: 'Kanvil changed or disconnected during final validation.' };
        if (active && work) {
          const conflict = plan?.guard?.defer({ ...selected, paths }, active.map(job => work.get(job.id)!));
          if (conflict) return conflict;
        }
        const labelJobs = previewPlan ? [...currentJobs, ...previewPlan.jobs] : currentJobs;
        const full = labelGated && fullLabel(c, labelJobs, fresh.runs, { ...selected, labels: checked.labels });
        if (full) return { reason: 'label-limit', slot: full, message: `Waiting for a free ${full} slot` };
      })();
      if (refusal) {
        queue.ready = queue.ready.filter(candidate => candidate.id !== selected!.id);
        const next = !ticketKey && !discovery && pickTicket();
        const nextProject = next && c.projects.find(project => project.trackerProjectId === next.projectId);
        if (next && nextProject) { queue.selected = next; project = nextProject; continue; }
        return decision(refusal.reason, refusal);
      }
      if (plan && currentQuota.driver !== plan.driver || options.provider && currentQuota.driver !== options.provider) return decision('provider-mapping-changed');
      if (authBlocked(currentQuota.driver)) return decision('provider-auth-expired');
      const currentManualCodex = manualPolicy && currentQuota.provider === 'Codex';
      if (!currentQuota.hasAllowance && !spendCredits) return decision(currentManualCodex ? 'codex-quota-exhausted' : 'quota-exhausted', { quota: currentQuota });
      const liveWaitLimit = waitingGate(c, currentJobs, fresh.runs);
      if (liveWaitLimit) return decision(liveWaitLimit);
      // Reviews start as soon as a release is found, so only ticket and discovery work wait for idle time.
      if ((!skip.has('idle') && !currentManualCodex && idleBlocked(c, currentActivity)) || (!skip.has('reserve') && !currentQuota.allowed)) return decision('gate-changed-before-dispatch', { quota: currentQuota });
      // Recheck capacity at reservation; only an explicit manual override can exceed it.
      if (busyProviders(currentJobs, fresh.runs, instances, c.monitoringTimeoutMinutes, c.concurrency, undefined, options).has(currentQuota.driver)) return decision('job-resumed-before-dispatch');
      if (review?.upstream) {
        const watched = project.upstreams.find(watched => watched.repo === review.upstream.repo);
        const state = watched && releaseState(project, watched, store, currentJobs);
        if (!state?.due || state.reviewed !== review.upstream.base || state.candidate?.candidate !== review.upstream.candidate || state.candidate.candidateCommit !== review.upstream.candidateCommit) return decision('upstream-changed-before-dispatch', { message: 'The review changed or is already owned. Refresh its status before trying again.' });
      }
      if (review?.repair) {
        const state = project.repairWorkflows.includes(review.repair.workflow) ? repairState(c, project, review.repair.workflow, store, currentJobs) : undefined;
        if (!state?.due || state.watch.finished?.id !== review.repair.runId) return decision('repair-changed-before-dispatch', { message: 'The failed run changed or already has a repair.' });
      }
      if (review?.reconcile && currentJobs.some(job => job.taskId === review.reconcile.taskId && !['complete', 'dismissed'].includes(job.state))) return decision('reconcile-running', { message: `${review.reconcile.ticketKey} already has an open run.` });
      const current = (clients.currentConfig ?? plan?.currentConfig ?? loadConfig)();
      if (current !== c && JSON.stringify(current) !== JSON.stringify(c)) return decision('configuration-changed-before-dispatch');
      if (activePlanId) {
        const currentPlan = store.plan(activePlanId);
        if (queue.selected && currentPlan?.dismissed?.includes(queue.selected.id)) return decision('plan-ticket-dismissed-before-dispatch');
        if (currentPlan?.state !== 'active') return decision('plan-cancelled-before-dispatch');
        if (currentPlan.model !== (options.auto ? 'auto' : preset.id) || currentPlan.provider !== options.provider) return decision('plan-provider-changed-before-dispatch');
      }
      if (discovery && !discoveryAvailable(project, currentJobs, store, plan?.skipProjects)) return decision('discovery-changed-before-dispatch');
      // Admission only: a later run can still fill the volume, and a foreground start never deletes worktrees to make room.
      if (space) {
        const at = { path: project.repoPath, requiredBytes: c.minFreeSpaceBytes };
        if ('error' in space) return decision('disk-space-check-failed', { ...at, message: `Not launched: free space on ${project.repoPath} could not be read (${safeError(space.error)}). Check the volume, or set minFreeSpaceBytes to 0 to skip this check.` });
        if (space.bytes < c.minFreeSpaceBytes) return decision('disk-space-low', { ...at, availableBytes: space.bytes, message: `Not launched: ${project.repoPath} has ${formatBytes(space.bytes)} free; ${formatBytes(c.minFreeSpaceBytes)} required. Open Cleanup to delete unused worktrees.` });
      }
      const kind: Job['kind'] = review?.repair ? 'repair' : review?.reconcile ? 'reconcile' : review ? 'upstream' : queue.selected ? 'ticket' : 'discovery';
      if (options.dryRun) {
        prepared.check();
        if (previewPlan && checked) previewPlan.jobs.push({ state: 'running', threadId: '', projectId: project.trackerProjectId, labels: checked.labels.map(label => label.name) });
        return decision('would-dispatch', { kind, project: project.name, projectId: project.trackerProjectId, ticket: queue.selected?.key, upstream: review?.upstream, repair: review?.repair, model: currentQuota.factoryRouting.model, quota: currentQuota });
      }
      const selectedModel = currentQuota.factoryRouting.model;
      // Manual Codex runs already skip idle and reserve checks.
      const waived = [...skip].filter(l => !currentManualCodex || !['idle', 'reserve'].includes(l)).map(l => ({ idle: 'idle', reserve: 'quota reserve', labels: 'label-limit', providers: 'provider-limit' })[l]);
      const modelReason = (options.continuation ? 'Started by a chain the user requested. ' : options.agent ? 'Started by an agent request. ' : options.manual ? `Manual dispatch${waived.length ? ` with ${waived.join('/')} thresholds overridden for this run` : ''}. ` : '') + currentQuota.factoryRouting.reason;
      const now = new Date().toISOString(), id = randomUUID();
      const job: Job = { id, providerDriver: currentQuota.driver, modelSelection: selectedModel, modelReason, ...(queue.selected?.difficulty ? { difficulty: queue.selected.difficulty } : {}), kind, ...(review?.upstream ? { upstream: review.upstream } : {}), ...(review?.repair ? { repair: review.repair } : {}), projectId: project.trackerProjectId, taskId: queue.selected?.id ?? review?.reconcile?.taskId ?? null, ticketKey: queue.selected?.key ?? review?.reconcile?.ticketKey ?? null, ...(queue.selected?.title ? { title: queue.selected.title } : {}), threadId: randomUUID(), messageId: randomUUID(), createdAt: now, state: 'dispatching', reason: 'Dispatch prepared', lastPersonalActivity: null, reportPath: join(c.stateDir, 'reports', `${id}.json`), command: null, prUrls: [], completedAt: null, phaseKey: randomBytes(16).toString('base64url') };
      if (checked) {
        job.labels = checked.labels.map(l => l.name);
        job.priority = checked.task.priority;
      }
      // A reconcile can deliver its ticket's work, so the ticket's labels keep their prompt guards and label slots.
      if (review?.reconcile) {
        const { taskId, ticketKey, labels, ...evidence } = review.reconcile;
        job.reconcile = evidence;
        job.labels = labels;
      }
      if (followed) job.feedbackTarget = true;
      const answer = checked && answerFor(store, checked.task);
      if (answer?.text) job.holdAnswer = { reason: answer.holdReason, text: answer.text };
      const u = job.upstream, r = job.repair;
      const title = job.kind === 'ticket' ? `Forge: ${job.ticketKey}` : job.kind === 'reconcile' ? `Forge reconcile: ${job.ticketKey}` : u ? `Upstream review: ${u.name} ${u.base}..${u.candidate}` : r ? `CI repair: ${project.name} ${r.workflow} run ${r.runId}` : `Forge discovery: ${project.name}`;
      // Ticket branches carry the ticket's kind (fix, feat, perf, ...) so release tooling can bump versions from them.
      // Keep the final native ticket metadata with the job for status and filtering.
      const branch = job.kind === 'ticket' ? `${branchKind(checked?.labels ?? queue.selected?.labels ?? [])}/${job.ticketKey}-factory-${id.slice(0, 8)}` : `${job.kind === 'repair' ? 'fix' : 'chore'}/factory-${job.kind}-${id.slice(0, 8)}`;
      // T3 creates the worktree from the project's workspace root, which must match project.repoPath (checked above).
      const launch = prepared.prepare({ id: job.threadId, projectId: project.runtimeProjectId, title,
        model: selectedModel, mode: c.runtimeMode, baseRef: project.baseBranch, branch,
        group: threadGroup(project, activePlanId ? store.plan(activePlanId)?.epic : undefined),
        messageId: job.messageId, prompt: promptFor(job, project, c, manualPolicy),
      });
      job.branch = branch; job.command = launch.command;
      // An automatic start with a saved answer is the start its owner asked for.
      job.requestId = options.requestId ?? answer?.requestId;
      prepared.check();
      const context = readContext();
      const own = () => { store.save(job); if (answer) dropAnswer(store, answer.ticketId); };
      if (context) context.own({ jobId: job.id, threadId: job.threadId }, own);
      else own(); // Durable ownership precedes the external write, including ambiguous timeouts.
      clearPreparation?.(); // The durable job now accounts for its labels; do not count it twice.
      store.set('lastProject', project.trackerProjectId);
      if (job.kind === 'discovery') store.set(`discoveryLast:${project.trackerProjectId}`, String(Date.now()));
      await launch.launch();
      const accepted = store.job(job.id)!; accepted.reason = 'T3 accepted dispatch'; store.save(accepted);
      return decision('dispatched', { jobId: job.id, threadId: job.threadId, project: project.name, projectId: project.trackerProjectId, ticket: job.ticketKey, upstream: job.upstream, repair: job.repair, model: selectedModel.model, modelReason, difficulty: job.difficulty, quota: currentQuota });
    }
  } finally { releaseTicket?.(); await prepared?.close(); if (ownsTracker) await tracker.close(); }
}

// Re-read each provider's allowance without a full pass; a reading older than quota.maxAgeSeconds is refreshed.
// Resolves false when a read failed or only a retained reading served. `instanceId` limits it to one provider.
export async function refreshQuota(c: Config, store: Store, runtime: Runtime, currentConfig = () => c, instanceId?: string) {
  if (!runtime.provider) return true;
  const identity = (config: Config) => JSON.stringify([config.runtime, config.models, config.quota, config.enabled, config.concurrency, config.idleMinutes, config.monitoringTimeoutMinutes]);
  const startedWith = identity(c);
  const instances = new Map((await backgroundRead(() => { return runtime.providers(); })).map(p => [p.instanceId, p.driver]));
  const stored = JSON.parse(store.get('streams') ?? '[]') as ProviderStream[];
  const present = new Set(stored.map(stream => stream.driver));
  const streams: ProviderStream[] = [
    ...stored,
    ...PROVIDERS.filter(p => !present.has(p.driver)).map((p): ProviderStream => ({
      driver: p.driver, provider: p.name, reason: c.enabled ? 'no-eligible-ticket' : 'disabled',
      active: [], planned: [], models: [],
    })),
  ];
  const targets = streams.filter(stream => !instanceId || c.models.some(p => instances.get(p.model.instanceId) === stream.driver && p.model.instanceId === instanceId));
  const publish = streamUpdate(store, 'streams', targets.map(stream => stream.driver));
  let threads: readonly RuntimeRun[] = [], shellError: string | undefined;
  try { threads = (await backgroundRead(() => runtime.snapshot())).runs; }
  catch (error) { shellError = safeError(error); }
  let fresh = true, covered = !instanceId;
  const read = async (instance: string, ids: string[]) => {
    const results = await backgroundRead(() => readModelQuotas(runtime, c, store.instanceReservations(instance), ids, false, true));
    if (!instanceId || instance === instanceId) fresh &&= results.every(result => result.quota && !result.quota.retained);
    return results;
  };
  for (const stream of streams) {
    const presets = c.models.filter(p => instances.get(p.model.instanceId) === stream.driver);
    if (instanceId && !presets.some(preset => preset.model.instanceId === instanceId)) continue;
    covered = true;
    const previousReasons = stream.models?.map(model => model.reason) ?? [];
    // A dispatch/queue refusal belongs to admission, rather than the model evaluator.
    const admission = !previousReasons.includes(stream.reason) && stream.reason !== stream.quotaError && !['ready', 'disabled', 'provider-disabled', 'provider-running', 'no-eligible-model', 'quota-exhausted', 'quota-budget'].includes(stream.reason) ? stream.reason : undefined;
    let results: Awaited<ReturnType<typeof readModelQuotas>> = [];
    const evaluatedProviders = new Map<string, RuntimeProvider | undefined>();
    for (const instance of new Set(presets.map(preset => preset.model.instanceId))) {
      results.push(...await read(instance, presets.filter(preset => preset.model.instanceId === instance).map(preset => preset.id)));
      evaluatedProviders.set(instance, runtime.peekProvider?.(instance));
    }
    const providerConstraint = (jobs: Job[]) => {
      const busy = busyProviders(jobs, threads, instances, c.monitoringTimeoutMinutes, c.concurrency);
      return c.concurrency[providerKey(stream.driver)] === 0 ? 'provider-disabled' : busy.has(stream.driver) ? 'provider-running' : !c.enabled ? 'disabled' : undefined;
    };
    const jobs = store.jobSummaries('capacity');
    let constraint = providerConstraint(jobs);
    let activity = shellError;
    if (!constraint && presets.some(preset => preset.automatic)) {
      try { if (!shellError && idleBlocked(c, await personalActivity(runtime, threads, jobs, store, c.monitoringTimeoutMinutes, stream.driver, instances))) activity = 'waiting-for-idle'; }
      catch (error) { activity = safeError(error); }
    }
    constraint = providerConstraint(store.jobSummaries('capacity'));
    // Events received during another model/activity read remain authoritative at publication.
    results = results.map(result => {
      const preset = presets.find(preset => preset.id === result.id)!, current = runtime.peekProvider?.(preset.model.instanceId);
      const changed = JSON.stringify(current) !== JSON.stringify(evaluatedProviders.get(preset.model.instanceId));
      if (!changed && 'error' in result) return result;
      const snapshot = changed ? current : result.snapshot;
      try {
        if (!snapshot || snapshot.driver !== stream.driver) throw new Error('Provider identity changed during quota refresh');
        return { id: result.id, quota: modelQuota(c, store.instanceReservations(preset.model.instanceId), result.id, snapshot, false) };
      } catch (error) { return { id: result.id, error }; }
    });
    stream.models = presets.map(preset => {
      const result = results.find(result => result.id === preset.id)!;
      const reason = authHeld(store, stream.driver, preset.model.instanceId) ? 'provider-auth-expired'
        : 'error' in result ? safeError(result.error) : !result.quota!.hasAllowance ? 'quota-exhausted' : !result.quota!.allowed ? 'quota-budget' : constraint ?? (!preset.automatic ? 'no-eligible-model' : activity ?? 'ready');
      return { id: preset.id, name: preset.name, reason };
    });
    const quota = results.find(result => result.quota)?.quota;
    if (quota) stream.quota = quota;
    if (!presets.length) stream.quota = undefined;
    const failed = results.find(result => 'error' in result);
    stream.quotaError = failed ? safeError(failed.error) : presets.length ? undefined : 'No model is configured for this provider';
    // A quota-only check never proves that a ticket can start.
    const reasons = stream.models.map(model => model.reason);
    stream.reason = constraint ?? (reasons.includes('ready') ? admission ?? 'no-eligible-ticket' : reasons[0] ?? 'no-eligible-model');
    if (identity(currentConfig()) === startedWith) publish([stream]);
  }
  // A provider without a displayed row still gets its read.
  const unlisted = c.models.filter(p => !covered && p.model.instanceId === instanceId).map(p => p.id);
  if (unlisted.length) await read(instanceId!, unlisted);
  return fresh;
}
