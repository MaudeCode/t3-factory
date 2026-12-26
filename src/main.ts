import { runManualRequest } from './manual-request.ts';
import { manageCleanup, cleanupRequestSchema, readCleanupCatalog } from './cleanup.ts';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'jsonc-parser';
import { setTimeout as delay } from 'node:timers/promises';
import { ConfigCache, loadConfig, type Config } from './config.ts';
import { Store, jobLabel } from './store.ts';
import { cycle, stopJob, dismissDeletedJob, cancelPlan, dismissPlanTicket, setPlanOverrides, setPlanProvider, orderPlans, readStatus, readCachedStatus } from './scheduler.ts';
import { log, safeError } from './log.ts';
import { FactoryService } from './service.ts';
import { callControl, commandFor, dispatchOptions, localCommand, readAnswer, refuseRunCaller, type ControlCommand } from './control.ts';
import { verifyCommits } from './git-verify.ts';
import { codexApprovalCommand } from './codex-approval.ts';
import { dismissSessionTicket } from './session-tickets.ts';
import { saveSettings, editConfig, modelCatalog, sourceCatalog } from './settings.ts';
import type { CycleOptions } from './scheduler.ts';
import { z, ZodError } from 'zod';
import { openRuntime, runtimePresentation, runtimeMilestones } from './runtimes.ts';
import type { Tracker } from './tracker.ts';
import { openTracker } from './trackers.ts';
import { ticketDetail, epicDetail } from './ticket-detail.ts';
import { timingDetail } from './time-report.ts';
import { createFactoryWeb, runWebControl, webSettings } from './web.ts';
import { Tokens } from './tokens.ts';
import { serveMcp } from './mcp.ts';
import { CowtailNotifier, cowtailSettings } from './cowtail.ts';
import { runtimeVersion } from './version.ts';

import { loadEnvironment } from './env.ts';
import * as names from './names.ts';
import { createOidc } from './oidc.ts';

loadEnvironment();
process.umask(0o077);
const command = process.argv[2] ?? 'status';
const configPath = names.configPath();
const settings = new ConfigCache(configPath);
const currentConfig = () => settings.read().config;
// Config switches the CLI and web toggles flip.
const switches: Record<string, { path: string[]; value: boolean; message: string }> = {
  pause: { path: ['enabled'], value: false, message: 'New dispatches paused. Existing T3 jobs continue.' },
  resume: { path: ['enabled'], value: true, message: 'New dispatches enabled; quota and idle gates still apply.' },
  'queue-pause': { path: ['queue', 'enabled'], value: false, message: 'Queued runs held. Running jobs continue.' },
  'queue-resume': { path: ['queue', 'enabled'], value: true, message: 'Queued runs start again; run limits still apply.' },
  'upstream-pause': { path: ['upstream', 'enabled'], value: false, message: 'New upstream reviews paused. Running reviews continue.' },
  'upstream-resume': { path: ['upstream', 'enabled'], value: true, message: 'Upstream reviews enabled; quota and run limits still apply.' },
  'repair-pause': { path: ['repair', 'enabled'], value: false, message: 'New CI repairs paused. Running repairs continue.' },
  'repair-resume': { path: ['repair', 'enabled'], value: true, message: 'CI repairs enabled; the cooldown, quota and run limits still apply.' },
  'triage-pause': { path: ['triage', 'enabled'], value: false, message: 'Inbox triage paused. A running report finishes.' },
  'triage-resume': { path: ['triage', 'enabled'], value: true, message: 'Inbox triage enabled; each provider\'s quota reserve still applies.' },
};
// Send this command to the running scheduler and print its reply. Without a scheduler, `fallback` does the work here and its result is printed;
// a request the scheduler took and never answered is reported, never repeated here.
async function forwardOrFallback<T extends ControlCommand['type']>(type: T, usage: string, fallback: (c: Config, owner: Extract<ControlCommand, { type: T }>) => unknown) {
  try {
    const c = loadConfig(configPath), parsed = commandFor(process.argv.slice(2));
    if (parsed?.type !== type) throw new Error(`Usage: forge ${usage}`);
    const owner = localCommand(parsed);
    const forwarded = await callControl(c.stateDir, owner);
    if (forwarded) process.exitCode = forwarded.code;
    console.log(JSON.stringify(forwarded ? forwarded.data : await fallback(c, owner as Extract<ControlCommand, { type: T }>)));
  } catch (e) { console.error(safeError(e)); process.exitCode = 1; }
}
async function checkLocalCaller(c: Config, store: Store, request: ControlCommand) {
  const refused = await refuseRunCaller(request, () => store.activeJobs(), async () => (await openRuntime(c).snapshot(true, true)).runs);
  if (refused) throw new Error((refused.data as { message: string }).message);
}
async function withStore<T>(c: Config, work: (store: Store) => T | Promise<T>) {
  const store = new Store(c.stateDir);
  try {
    if (!store.claim()) throw new Error('Scheduler owns this state directory but is not answering; offline change refused');
    return await work(store);
  } finally { store.close(); }
}
// Keep authenticated web requests as control commands even without a scheduler. Sending them through
// the CLI would check the web server's worktree, and trusting JSON on stdin would let a CLI caller opt out.
async function offlinePlan(c: Config, command: Extract<ControlCommand, { type: 'plan-override' | 'plan-provider' }>) {
  return withStore(c, async store => {
    await checkLocalCaller(c, store, command);
    return command.type === 'plan-override' ? setPlanOverrides(store, command.planId, command.overrideLimits)
      : setPlanProvider(c, store, command.planId, { provider: command.provider, model: command.model });
  });
}
async function offlineCycle(request: Extract<ControlCommand, { type: 'dispatch' | 'once' }>, stopped: () => boolean) {
  const options = request.options as CycleOptions;
  let store: Store | undefined;
  let decide: ReturnType<Store['decisionRecorder']> | undefined;
  try {
    const freshConfig = () => settings.read(true).config;
    const c = freshConfig();
    store = new Store(c.stateDir);
    let claimed = store.claim();
    for (let retry = 0; !claimed && options.manual && retry < 20 && !stopped(); retry++) {
      await delay(500); claimed = store.claim();
    }
    if (!claimed) { store.close(); store = undefined; throw new Error('The scheduler is busy and not answering on its control socket. Try again shortly.'); }
    await checkLocalCaller(c, store, request);
    if (!(options.manual && options.dryRun)) decide = store.decisionRecorder({ workKind: 'tickets', manual: options.manual });
    if (options.manual) return await runManualRequest(c, store, options, async (work, _foreground, meta) => {
      await meta.context.run(() => work(0));
    }, opts => cycle(c, store!, opts, { decide, currentConfig: freshConfig }));
    const data = await cycle(c, store, options, { decide, currentConfig: freshConfig });
    const failed = options.doctor && (data as { triageSandbox?: { ok: boolean } }).triageSandbox?.ok === false;
    return { code: failed ? 1 : 0, data };
  } catch (e) {
    const message = safeError(e);
    if (store && !(options.manual && options.dryRun)) {
      (decide ?? store.decisionRecorder({ workKind: 'tickets', manual: options.manual }))({ reason: 'error', message, at: new Date().toISOString() });
    }
    return { code: 1, data: { message }, error: true };
  } finally { store?.close(); }
}
// A section switch needs its section; the message names what is missing.
// Sections that need a prompt in the file before their switch means anything. Repairs default theirs, so they are not here.
const sections: Record<string, string> = { upstream: 'No upstream reviews are configured', triage: 'No inbox triage is configured' };
if (command === 'web') {
  const { config, secret, oidc, mcp } = webSettings();
  const c = currentConfig(), store = new Store(c.stateDir), version = runtimeVersion(join(import.meta.dirname, '..'));
  let titles: Map<string, string> | undefined, titleRevision = '';
  const refreshTitles = (revisions = store.statusRevisions()) => {
    const revision = `${revisions.plans}/${revisions.sessionTickets}`;
    if (titleRevision === revision) return;
    titleRevision = revision;
    if (titles) compactSource = undefined;
    titles = undefined;
  };
  const knownTitle = (taskId: string | null) => taskId ? (titles ??= store.runTitles()).get(taskId) : undefined;
  const compact = (j: any) => ({ id: j.id, historyOnly: j.historyOnly, taskId: j.taskId, title: j.title || j.reconcile?.title || knownTitle(j.taskId), projectId: j.projectId, ticketKey: j.ticketKey, kind: j.kind, upstream: j.upstream, repair: j.repair, label: jobLabel(j), state: j.state, reason: j.reason, createdAt: j.createdAt, completedAt: j.completedAt, dismissedAt: j.dismissedAt, threadId: j.threadId, thread: j.thread, workspaceCleanup: j.workspaceCleanup, workspaceCleanedAt: j.workspaceCleanedAt, workspaceCleanupError: j.workspaceCleanupError, workspaceCleanupBlockedAt: j.workspaceCleanupBlockedAt, prUrls: j.prUrls, modelSelection: j.modelSelection, modelReason: j.modelReason, providerDriver: j.providerDriver, difficulty: j.difficulty, labels: j.labels, priority: j.priority, lastExecutionAt: j.lastExecutionAt, lastPersonalActivity: j.lastPersonalActivity });
  let inventoryRefresh: Promise<unknown> | undefined, inventoryError: string | undefined;
  let cachedStatus: ReturnType<typeof readCachedStatus> | undefined;
  let statusVersion = 0;
  let links: { settings: Config['runtime']; runtime: ReturnType<typeof openRuntime> } | undefined;
  let compactSource: NonNullable<typeof cachedStatus>['status']['jobs'] | undefined;
  let refreshRequested = false;
  let compactJobs: ReturnType<typeof compact>[] = [];
  settings.watchChanges(() => { refreshRequested = true; });
  const hooks = runtimeMilestones.open(store, currentConfig, config.publicOrigin);
  const leases = new AbortController();
  store.onEvent = new CowtailNotifier(store, () => cowtailSettings(currentConfig())).notify;
  const server = createFactoryWeb({ config, secret, milestone: hooks.receive, oidc: oidc ? await createOidc(oidc, config.publicOrigin, undefined, Date.now, join(c.stateDir, "web-sessions.json")) : undefined, dataDir: c.stateDir,
    mcp: mcp ? { config: currentConfig, store } : undefined, tokens: new Tokens(store.db),
    offlineOwner: async command => {
      if (command.type === 'dispatch') return offlineCycle(command, () => leases.signal.aborted);
      try { return { code: 0, data: await offlinePlan(currentConfig(), command) }; }
      catch (error) { return { code: 1, data: { message: safeError(error) } }; }
    },
    ticketKeyRevision: () => store.get('ticketKeyRevision'),
    readState: () => {
      refreshRequested = true;
      const { config: current, version: configVersion } = settings.read();
      cachedStatus = readCachedStatus(current, store, configVersion === statusVersion ? cachedStatus : undefined);
      statusVersion = configVersion;
      const { status } = cachedStatus;
      refreshTitles(cachedStatus.revisions);
      if (status.jobs !== compactSource) {
        compactSource = status.jobs;
        compactJobs = status.jobs.map(compact);
      }
      refreshRequested = false;
      const { displayName, shortName } = runtimePresentation(current);
      return { runtimeName: displayName, runtimeShortName: shortName, config: current, status: { ...status, jobs: compactJobs, milestones: current.runtime.milestones === false ? { disabled: true } : hooks.status }, version, now: new Date().toISOString() };
    },
    cleanupInventory: input => {
      const current = currentConfig(), data = readCleanupCatalog(current, store, input.offset, input.limit, input);
      if ((input.refresh || !data.checkedAt) && !inventoryRefresh) {
        inventoryError = undefined;
        inventoryRefresh = runWebControl(c.stateDir, { type: 'cleanup', input }).then(result => { if (result.code) inventoryError = safeError(result.data?.message ?? 'Inventory refresh failed'); }).catch(error => { inventoryError = safeError(error); }).finally(() => { inventoryRefresh = undefined; });
      }
      return { ...data, errors: inventoryError ? [...data.errors, { repository: 'Inventory', message: inventoryError }] : data.errors, refreshing: !inventoryError && (data.refreshing || !!input.refresh) };
    },
    history: (after, taskId) => {
      refreshTitles();
      if (after === undefined) return store.history(taskId).map(compact).toReversed();
      const { jobs, changed } = store.historySince(after);
      return { jobs: jobs.map(compact).toReversed(), cursor: new Date(changed).toISOString() };
    },
    threadLink: id => {
      const current = currentConfig();
      if (!links || !isDeepStrictEqual(links.settings, current.runtime)) {
        void links?.runtime.close();
        links = { settings: current.runtime, runtime: openRuntime(current) };
      }
      return links.runtime.runLink(id);
    },
    report: (id) => {
      refreshTitles();
      const job = store.job(id);
      if (!job) return undefined;
      const pending = job.thread?.pendingId;
      const resolvedInputId = pending && store.inputResolved(id, pending) ? pending : undefined;
      return { job: compact(job), resolvedInputId, events: store.events(200, id).sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.id - b.id), report: existsSync(job.reportPath) ? JSON.parse(readFileSync(job.reportPath, 'utf8')) : null, timing: timingDetail(job) };
    },
    // Runs only while a page is subscribed: the scheduler's writes show in the Store's data version, settings in the config file.
    watch: (notify) => {
      let lastMilestones = hooks.status;
      return store.watch(() => { lastMilestones = hooks.status; notify(); }, 1000,
        () => lastMilestones !== hooks.status || refreshRequested || (cachedStatus?.expiresAt ?? 0) <= Date.now());
    },
  });
  server.listen(config.port, config.host, () => {
    console.log(`Forge web controls listening on ${config.host}:${config.port}`);
    void hooks.follow(leases.signal);
  });
  const shutdown = () => { leases.abort(); settings.close(); void links?.runtime.close(); server.closeAllConnections(); server.close(); store.close(); };
  process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
} else if (command === 'cleanup-cancel') {
  const c = loadConfig(configPath);
  const result = await callControl(c.stateDir, { type: 'cleanup-cancel', inspectionId: z.uuid().parse(process.argv[3]) });
  console.log(JSON.stringify(result?.data ?? { cancelled: false }));
} else if (command === 'cleanup') {
  let store: Store | undefined, tracker: Tracker | undefined;
  try {
    const input = cleanupRequestSchema.parse(JSON.parse(readFileSync(0, 'utf8'))), c = loadConfig(configPath);
    const forwarded = await callControl(c.stateDir, { type: 'cleanup', input, operator: process.argv[3] });
    if (forwarded) { console.log(JSON.stringify(forwarded.data)); process.exitCode = forwarded.code; }
    else {
      store = new Store(c.stateDir);
      if (!store.claim()) throw new Error('Scheduler owns this state directory but is not answering; cleanup refused');
      const lazy = { task: async (id: string) => { if (!tracker) { tracker = openTracker(c); await tracker.connect(); } return tracker.task(id); } } as Tracker;
      console.log(JSON.stringify(await manageCleanup(c, store, openRuntime(c), lazy, input, process.argv[3] ?? 'local CLI operator')));
    }
  } catch (e) { console.error(safeError(e)); process.exitCode = 1; }
  finally { await tracker?.close().catch(() => {}); store?.close(); }
} else if (command === 'job-stop') {
  // The running scheduler stops the thread and reconciles at once; otherwise stop it here and leave reconciliation to the next pass.
  await forwardOrFallback('job-stop', 'job-stop JOB_ID', (c, owner) => withStore(c, store => stopJob(store, openRuntime(c), owner.jobId)));
} else if (command === 'phase') {
  // Only the running scheduler stamps a phase, with its own clock; there is no local fallback.
  await forwardOrFallback('job-phase', 'phase JOB_ID PHASE_KEY PHASE', () => { throw new Error('The Forge scheduler is not running'); });
} else if (command === 'job-dismiss') {
  // The running scheduler dismisses through its writer. Without one, this process claims the state directory first.
  await forwardOrFallback('job-dismiss', 'job-dismiss JOB_ID [--reset-ticket]', (c, owner) => withStore(c, async store => {
    let tracker: Tracker | undefined;
    const connect = async () => { if (!tracker) { tracker = openTracker(c); await tracker.connect(); } return tracker; };
    try { return await dismissDeletedJob(c, store, openRuntime(c), connect, owner.jobId, owner.resetTicket); }
    finally { await tracker?.close().catch(() => {}); }
  }));
} else if (command === 'plan-cancel') {
  await forwardOrFallback('plan-cancel', 'plan-cancel PLAN_ID', (c, owner) => withStore(c, store => cancelPlan(store, owner.planId)));
} else if (command === 'plan-dismiss') {
  await forwardOrFallback('plan-dismiss', 'plan-dismiss PLAN_ID TASK_ID', (c, owner) => withStore(c, store => dismissPlanTicket(store, owner.planId, owner.taskId)));
} else if (command === 'plan-order') {
  // Set which active queued runs, chains and Epics get free slots first.
  await forwardOrFallback('plan-order', 'plan-order PLAN_ID...', (c, owner) => withStore(c, store => orderPlans(store, owner.planIds)));
} else if (command === 'plan-override') {
  // Change the limits an active chain or Epic overrides; no flag means it respects them all from here on.
  await forwardOrFallback('plan-override', 'plan-override PLAN_ID [--override-limits | --override idle,reserve,labels,providers]', offlinePlan);
} else if (command === 'plan-provider') {
  // Change the provider or model an active queued run, chain or Epic runs on; no flag sets Auto.
  await forwardOrFallback('plan-provider', 'plan-provider PLAN_ID [--model auto|MODEL_ID] [--provider codex|claudeAgent|antigravity]', offlinePlan);
} else if (command === 'session-dismiss') {
  await forwardOrFallback('session-dismiss', 'session-dismiss TASK_ID', (c, owner) => withStore(c, store => dismissSessionTicket(store, owner.taskId)));
} else if (command === 'triage-run') {
  // Triage now: one forced pass in the running scheduler, past the pause and the quota reserve; with a ticket ID, for that report alone.
  await forwardOrFallback('triage-run', 'triage-run [TICKET_ID]', () => { process.exitCode = 1; return { message: 'The scheduler is not running. Start it to triage reports.' }; });
} else if (command === 'triage-retry' || command === 'triage-close' || command === 'triage-promote') {
  // The owner's decision on one open inbox report, by its tracker ticket ID.
  await forwardOrFallback('triage-report', command === 'triage-close' ? 'triage-close TICKET_ID [--reason cannot_reproduce|out_of_scope|no_action]' : `${command} TICKET_ID [--override-limits]`,
    () => { process.exitCode = 1; return { message: 'The scheduler is not running. Start it to change reports.' }; });
} else if (command === 'ticket' || command === 'epic') {
  try {
    const c = loadConfig(configPath), key = process.argv[3] ?? '';
    const request = commandFor([command, key]);
    const forwarded = request && await callControl(c.stateDir, request);
    if (forwarded) { console.log(JSON.stringify(forwarded.data)); process.exitCode = forwarded.code; }
    else {
      const tracker = openTracker(c);
      try {
        await tracker.connect();
        const detail = await (command === 'epic' ? epicDetail : ticketDetail)(c, tracker, key);
        console.log(JSON.stringify(detail ?? { notFound: true, message: `${command === 'epic' ? 'Epic' : 'Ticket'} not found` }));
        process.exitCode = detail ? 0 : 1;
      } finally { await tracker.close(); }
    }
  } catch (e) { console.log(JSON.stringify({ message: safeError(e) })); process.exitCode = 1; }
} else if (command === 'mcp') {
  settings.watchChanges();
  serveMcp(currentConfig().stateDir, currentConfig);
} else if (command === 'web-pair') {
  try {
    const { config, secret, oidc } = webSettings();
    if (oidc) throw new Error('Pairing is disabled. Open the public address and sign in with SSO.');
    const result = await fetch(`http://${config.host}:${config.port}/api/pair`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` } });
    if (!result.ok) throw new Error('Could not create a pairing link. Check that the web service is running.');
    console.log(JSON.stringify(await result.json()));
  } catch (e) { console.error(safeError(e)); process.exitCode = 1; }
} else if (command === 'model-catalog' || command === 'sources') {
  const c = loadConfig(configPath), runtime = openRuntime(c);
  const tracker = command === 'sources' ? openTracker(c) : undefined;
  try {
    if (tracker) await tracker.connect();
    console.log(JSON.stringify(tracker ? await sourceCatalog(runtime, tracker) : await modelCatalog(runtime)));
  } catch (e) { console.error(safeError(e)); process.exitCode = 1; }
  finally { await tracker?.close().catch(() => {}); }
} else if (command === 'cowtail-test') {
  // The Settings test button: one push through the configured Cowtail source, whatever the per-event settings say.
  try {
    const outcome = await new CowtailNotifier({ jobPrUrls: () => [] }, () => cowtailSettings(loadConfig(configPath))).test();
    console.log(JSON.stringify(outcome));
    if (!outcome.ok && !('reason' in outcome)) process.exitCode = 1;
  } catch (e) { console.error(safeError(e)); process.exitCode = 1; }
} else if (command === 'config-get' || command === 'config-save') {
  try {
    const result = command === 'config-get' ? loadConfig(configPath) : saveSettings(JSON.parse(readFileSync(0, 'utf8')), configPath);
    console.log(JSON.stringify(result));
  } catch (e) { console.error(e instanceof ZodError ? e.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') : safeError(e)); process.exitCode = 1; }
} else if (command === 'verify-commits') {
  try {
    const [, , , base, repository] = process.argv;
    if (!base || process.argv.length > 5) throw new Error('Usage: forge verify-commits BASE [OWNER/REPO]');
    console.log(JSON.stringify({ commits: await verifyCommits(process.cwd(), base, repository), repository }));
  } catch (e) { console.error(safeError(e)); process.exitCode = 1; }
} else if (command === 'approval-record' || command === 'approval-check') {
  try {
    const [, , , repository, number, file] = process.argv;
    if (!repository || !number || !file) throw new Error('Usage: forge approval-record|approval-check owner/repo PR_NUMBER PROOF_FILE');
    const result = await codexApprovalCommand(command, repository, number, file);
    console.log(JSON.stringify(result));
    if ('approved' in result && !result.approved) process.exitCode = 1;
  } catch (e) { console.error(safeError(e)); process.exitCode = 1; }
} else if (Object.hasOwn(switches, command)) {
  const { path, value, message } = switches[command];
  const text = readFileSync(configPath, 'utf8');
  if (sections[path[0]] && !parse(text, [], { allowTrailingComma: true })?.[path[0]]) {
    console.error(sections[path[0]]); process.exitCode = 1;
  } else {
    editConfig(configPath, [[path, value]]);
    console.log(message);
  }
} else if (command === 'status') {
  const c = loadConfig(configPath), store = new Store(c.stateDir);
  console.log(JSON.stringify(readStatus(c, store), null, 2)); store.close();
} else if (command === 'run') {
  const service = new FactoryService(configPath);
  const shutdown = () => { service.stop().finally(() => process.exit(0)); };
  process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
  try { await service.start(); } catch (e) { console.error(safeError(e)); process.exitCode = 1; }
} else if (['doctor', 'once', 'dispatch'].includes(command)) {
  const options: CycleOptions = command === 'dispatch' ? readAnswer(dispatchOptions(process.argv.slice(3))) : { dryRun: process.argv.includes('--dry-run'), doctor: command === 'doctor' };
  // A running scheduler runs dispatches, checks, dry runs, and diagnostics itself, so they never wait on its store claim.
  const request = command === 'dispatch' ? localCommand({ type: 'dispatch', options: { ...options } }) : { type: 'once' as const, options: { ...options } };
  const forwarded = await callControl(loadConfig(configPath).stateDir, request);
  if (forwarded) {
    log('decision', forwarded.data as Record<string, unknown>);
    process.exitCode = forwarded.code;
  } else {
    let stop = false;
    process.once('SIGTERM', () => { stop = true; });
    process.once('SIGINT', () => { stop = true; });
    const result = await offlineCycle(request, () => stop);
    if ('error' in result || options.manual) log('error' in result ? 'error' : 'decision', result.data as Record<string, unknown>);
    process.exitCode = result.code;
  }
} else {
  console.error('Usage: forge status | doctor | once [--dry-run] | run | pause | resume | queue-pause | queue-resume | upstream-pause | upstream-resume | repair-pause | repair-resume | triage-pause | triage-resume | triage-run [TICKET_ID] | triage-retry TICKET_ID [--override-limits] | triage-promote TICKET_ID [--override-limits] | triage-close TICKET_ID [--reason cannot_reproduce|out_of_scope|no_action] | ticket KEY | epic EPIC_ID | config-get | config-save | model-catalog | sources | cowtail-test | web | web-pair | mcp | job-stop JOB_ID | phase JOB_ID PHASE_KEY PHASE | job-dismiss JOB_ID [--reset-ticket] | plan-cancel PLAN_ID | plan-dismiss PLAN_ID TASK_ID | plan-order PLAN_ID... | plan-override PLAN_ID [--override-limits | --override idle,reserve,labels,providers] | plan-provider PLAN_ID [--model auto|MODEL_ID] [--provider codex|claudeAgent|antigravity] | session-dismiss TASK_ID | cleanup [OPERATOR] < REQUEST_JSON | cleanup-cancel INSPECTION_ID | verify-commits BASE [OWNER/REPO] | approval-record OWNER/REPO PR_NUMBER PROOF_FILE | approval-check OWNER/REPO PR_NUMBER PROOF_FILE | dispatch [--ticket KEY [--answer-file PATH] | --reconcile KEY | --upstream OWNER/REPO | --epic EPIC_ID] [--model auto|MODEL_ID] [--provider codex|claudeAgent|antigravity] [--override-limits | --override idle,reserve,labels,providers] [--chain first|all] [--dry-run]');
  process.exitCode = 2;
}
