import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { cleanupPending, cleanupCompletedWorkspace } from './cleanup.ts';
import { readCompletionReport, verifyCompletionReport, waitForReport, currentReport, jobProject, type CompletionReport } from './completion.ts';
import type { Config } from './config.ts';
import { jobPhases, type ControlCommand, type ControlResult } from './control.ts';
import { log, safeError } from './log.ts';
import { providerAuthPass } from './provider-auth.ts';
import { writeAtomic } from './operations.ts';
import { readAll, backgroundCheckpoint } from './read-context.ts';
import type { RuntimeRun, Runtime } from './runtime.ts';
import { UNCONFIRMED_LAUNCH, jobLabel, type Store, type Job } from './store.ts';
import { stableRequestId, type Tracker } from './tracker.ts';
import type { GitHub } from './github-client.ts';
import { reviewedCandidate, pendingGateWake } from './watches.ts';
import { captureTimeReport } from './time-report.ts';
import { git } from './workspace.ts';

const TURN_END_GRACE_MS = 60_000;

function mergePullRequests(job: Job, urls: string[]) {
  if (urls.some(url => !job.prUrls.includes(url))) job.prUrls = [...new Set([...job.prUrls, ...urls])];
}

// What a verified report records, whether its run completes or the owner settled its thread first.
async function recordVerifiedReport(c: Config, store: Store, job: Job, report: CompletionReport) {
  mergePullRequests(job, report.prUrls);
  // Its merge starts a run of each watched workflow, so the next pass reads them.
  if (report.prUrls.length) store.set(`repairExpect:${job.projectId}`, new Date().toISOString());
  if (job.kind === 'repair') job.repair = { ...job.repair!, repaired: report.repairedJobs, unrepaired: report.unrepairedJobs };
  if (job.kind === 'upstream') { const reviewed = await reviewedCandidate(job, report); if (reviewed) store.set(`upstreamReviewed:${job.upstream!.repo}`, reviewed); }
  else if (job.kind === 'discovery' && !report.createdTaskIds.length) store.set(`discoveryAfter:${job.projectId}`, String(Date.now() + c.discovery.emptyCooldownHours * 3_600_000));
}
// Dismissal keeps the workspace's branch, path and head so cleanup can still verify it.
export const unconfirmedLaunchDismissed = (job: Pick<Job, 'state' | 'reason'>) =>
  job.state === 'dismissed' && job.reason === UNCONFIRMED_LAUNCH;
export const lateLaunchHasWork = (thread: RuntimeRun, timeout: number) =>
  thread.phase(timeout) === 'executing' || thread.phase() === 'waiting-on-human' || thread.backgroundWork.length > 0;

async function dismissJob(c: Config, store: Store, runtime: Runtime, job: Job, reason: string, at?: { branch: string | null; worktreePath: string | null }, github?: GitHub) {
  job.state = 'dismissed'; job.reason = reason;
  job.dismissedBranch = at?.branch ?? undefined; job.dismissedWorktreePath = at?.worktreePath ?? undefined;
  if (at?.worktreePath && existsSync(at.worktreePath)) {
    try { job.dismissedHead = await git(at.worktreePath, ['rev-parse', 'HEAD']); } catch { /* Keep unknown artifacts protected. */ }
  }
  // Stamped with the save, after the await: history deltas select by change time, so a time taken before another job's later save would fall behind the page's cursor.
  job.dismissedAt = new Date().toISOString();
  store.save(job); log('job-dismissed', { jobId: job.id, threadId: job.threadId });
  await captureTimeReport(c, store, runtime, job, github);
}

export async function reconcile(c: Config, store: Store, runtime: Runtime, tracker: Tracker, threads: readonly RuntimeRun[], allowMonitorStop = true, allowCleanup = true, github?: GitHub) {
  const auth = providerAuthPass(store, runtime);
  let listed: Promise<readonly RuntimeRun[]> | undefined;
  const byId = new Map(threads.map(t => [t.id, t]));
  // Listed threads include late launches even after cleanup found no workspace.
  await readAll(store.reconcileJobIds(byId.keys()).map(id => store.exclusive([`job:${id}`], async () => {
    await backgroundCheckpoint();
    const job = store.job(id, 'branch')!;
    // The provider catalog may report sign-out later than the failed turn.
    const canPauseForAuth = allowMonitorStop && (job.state !== 'waiting' || !!job.reportMissing);
    delete job.reportMissing;
    const t = byId.get(job.threadId);
    if (t && job.authWait && (t.latestTurnId !== job.authWait.turnId || t.phase() !== 'settled' || t.settlement === 'settled' || currentReport(job, t))) delete job.authWait;
    if (t && unconfirmedLaunchDismissed(job) && lateLaunchHasWork(t, c.monitoringTimeoutMinutes)) {
      if (allowMonitorStop) {
        try { await runtime.stop(job.threadId); }
        catch (error) { log('late-launch-stop-failed', { jobId: job.id, error: safeError(error) }); }
      }
      return;
    }
    if (t && allowMonitorStop && allowCleanup && cleanupPending(job)) {
      if (job.command === undefined) job.command = store.job(job.id)!.command;
      await cleanupCompletedWorkspace(c, store, runtime, tracker, job);
    }
    if (job.state === 'dismissed') return;
    // Keep the session's links through waits and verification failures.
    if (t && job.state !== 'complete') mergePullRequests(job, t.pullRequests.filter(p => p.source !== 'stack-dismissed').map(p => p.url));
    if (t?.settlement === 'settled' && t.phase(c.monitoringTimeoutMinutes) !== 'executing') {
      try {
        if (t.phase() === 'waiting-on-human') throw new Error('T3 is awaiting human input');
        if (job.state !== 'complete' || existsSync(job.reportPath)) {
          const report = readCompletionReport(job, t);
          if (report.status === 'awaiting-human') throw new Error(report.reason);
          if (job.state !== 'complete') { await verifyCompletionReport(c, tracker, job, t, report); await recordVerifiedReport(c, store, job, report); }
        }
      } catch (error) { waitForReport(job, t, store, error); store.save(job); return; }
      job.lastExecutionAt ??= t.latestRunCompletedAt ?? t.updatedAt;
      await dismissJob(c, store, runtime, job, 'Dismissed by settling the task in T3', t, github); return;
    }
    if (job.state === 'complete') { if (t && allowMonitorStop && job.workspaceCleanedAt) await settleFinished(runtime, job, t); return; }
    if (!t) {
      // A thread T3 has shown before and no longer lists, even among archived threads, was deleted: its run cannot resume.
      if (job.thread && !(await (listed ??= runtime.snapshot(true).then(s => s.runs))).some(x => x.id === job.threadId)) {
        await dismissJob(c, store, runtime, job, 'Dismissed because its T3 thread was deleted', job.thread, github); return;
      }
      const age = Date.now() - Date.parse(job.createdAt);
      if (!job.thread && job.state === 'dispatching' && job.reason === 'T3 accepted dispatch') return;
      if (allowMonitorStop && !job.thread && job.state === 'dispatching' && age >= c.launchWindowMinutes * 60_000) {
        const release = job.taskId ? store.tryLock(`ticket:${job.taskId}`) : undefined;
        if (job.taskId && !release) return;
        try {
          if (await runtime.runMissing(job.threadId) !== true) return;
          if (job.taskId) await returnTicketToReady(c, tracker, job, UNCONFIRMED_LAUNCH);
          await dismissJob(c, store, runtime, job, UNCONFIRMED_LAUNCH);
          store.record('job.dismiss', UNCONFIRMED_LAUNCH, { ticketKey: job.ticketKey, projectId: job.projectId }, job.id);
        } catch (error) { log('unconfirmed-launch-reconcile-failed', { jobId: job.id, error: safeError(error) }); }
        finally { release?.(); }
        return;
      }
      if (age > 5 * 60_000) {
        job.state = 'dispatching'; job.reason = 'Dispatch outcome unknown; retain the execution slot until T3 can be reconciled';
      }
      store.save(job); return;
    }
    if (github && runtime.wakeRun && allowMonitorStop && job.state === 'running' && !t.archivedAt && t.settlement !== 'settled' &&
        waitingOnChecks(t, c.monitoringTimeoutMinutes) && !currentReport(job, t)) {
      try {
        const wake = await pendingGateWake(store, github, job, t);
        if (wake) {
          // A native wake, user input or an unwatch during the GitHub read wins.
          const fresh = (await runtime.snapshot(false, true)).runs.find(x => x.id === t.id);
          if (fresh && fresh.latestTurnId === t.latestTurnId && !fresh.archivedAt && fresh.settlement !== 'settled' &&
              waitingOnChecks(fresh, c.monitoringTimeoutMinutes) && !currentReport(job, fresh) &&
              isDeepStrictEqual(fresh.pullRequests, t.pullRequests)) {
            await runtime.wakeRun(t.id, wake.request, wake.text);
            wake.delivered();
          }
        }
      } catch (error) { log('pr-gate-wake-failed', { jobId: job.id, error: safeError(error) }); }
    }
    if (t.stalledMonitor(c.monitoringTimeoutMinutes)) {
      if (!allowMonitorStop) {
        job.state = 'running'; job.reason = 'Stalled background monitor; normal service cycle will stop it before releasing the slot';
        store.save(job); return;
      }
      // Stop only this owned idle session before releasing its slot: an old watcher
      // must not wake the agent in parallel with the next autonomous job.
      const fresh = (await runtime.snapshot()).runs.find(x => x.id === job.threadId);
      if (fresh && fresh.stalledMonitor(c.monitoringTimeoutMinutes)) {
        await runtime.stop(job.threadId);
        job.state = 'running'; job.reason = 'Stopping stalled background monitor; awaiting T3 confirmation';
        if (!existsSync(job.reportPath)) {
          writeAtomic(job.reportPath, JSON.stringify({ jobId: job.id, status: 'awaiting-human', reason: `Background monitor made no turn progress for ${c.monitoringTimeoutMinutes} minutes. Session stopped; inspect review results and resume this thread. Merge authorization and required human validation still apply.`, prUrls: job.prUrls, createdTaskIds: [] }) + '\n');
        }
        log('stalled-monitor-stop-requested', { jobId: job.id, threadId: job.threadId });
      }
      store.save(job); return;
    }
    if (t.phase(c.monitoringTimeoutMinutes) === 'executing' || ['dispatching', 'running'].includes(job.state)) job.lastExecutionAt = t.updatedAt;
    job.thread = { title: t.title, status: t.status, branch: t.branch, worktreePath: t.worktreePath, updatedAt: t.updatedAt, pending: t.pendingInput?.kind ?? null, pendingId: t.pendingInput?.id, pendingAt: t.pendingInput?.createdAt, background: t.backgroundWork.map(b => b.kind) };
    if (t.phase() === 'waiting-on-human') { job.state = 'waiting'; job.reason = 'T3 is awaiting human input'; }
    else if (t.phase(c.monitoringTimeoutMinutes) === 'executing') {
      if (job.state === 'waiting') job.resumedAt = new Date().toISOString();
      job.state = 'running';
      job.reason = waitingOnChecks(t, c.monitoringTimeoutMinutes) ? 'Waiting on pull request checks and review'
        : t.phase(c.monitoringTimeoutMinutes, false) !== 'executing' && t.backgroundWork.some(b => b.kind === 'command') ? 'Waiting for background commands'
        : 'Claude is executing';
    }
    // An unfinished turn yielded to its commands; their notification resumes it. A current report is still verified below.
    else if (t.waitingForCommands(c.monitoringTimeoutMinutes) && !currentReport(job, t)) { job.state = 'running'; job.reason = 'Waiting for background commands'; }
    // An explicit auth failure needs attention even during the normal turn-end grace.
    else if (await auth.pause(job, t, canPauseForAuth)) { store.save(job); return; }
    // A provider can end a turn and start the next moments later (T3 lists background work only once the run settles),
    // so a turn that just ended without a report is not yet a human wait. The poll after the grace decides.
    else if (Date.now() - Date.parse(t.latestRunCompletedAt ?? '') < TURN_END_GRACE_MS && !currentReport(job, t)) { job.state = 'running'; job.reason = 'Turn just ended; waiting to see whether it resumes'; }
    else {
      try {
        const report = readCompletionReport(job, t);
        if (report.status === 'awaiting-human') { job.state = 'waiting'; job.reason = report.reason; }
        else {
          await verifyCompletionReport(c, tracker, job, t, report);
          await recordVerifiedReport(c, store, job, report);
          job.state = 'complete'; job.reason = report.reason; job.completedAt = new Date().toISOString();
          log('job-complete', { jobId: job.id, ticket: job.ticketKey, prUrls: job.prUrls });
        }
      } catch (error) { waitForReport(job, t, store, error); }
    }
    store.save(job);
    if (job.state === 'complete') await captureTimeReport(c, store, runtime, job, github);
  })));
  if (allowMonitorStop) await auth.finish(c, tracker);
}

// A verified finished run leaves the owner's T3 list on its own once its workspace is cleaned up, whatever its kind and
// whether or not it merged a pull request; a workspace cleanup refused keeps it in view. T3's automatic settlement refuses
// if the thread changed since this snapshot or the owner set its state himself; Forge also leaves pinned threads and
// threads with automatic settlement turned off alone, as T3 does.
async function settleFinished(runtime: Runtime, job: Job, t: RuntimeRun) {
  if (!t.autoSettleAllowed || t.archivedAt || t.hasActiveRun || t.pendingInput || t.backgroundWork.length || t.phase() === 'executing' || t.phase() === 'waiting-on-human') return;
  try { await runtime.settleRun(t); }
  catch (error) { log('job-settle-failed', { jobId: job.id, threadId: t.id, reason: safeError(error) }); }
}

// Only a settled turn waiting exclusively on a watched pull request's checks and review frees its slot.
// Local commands and other monitors still use this machine and resume the provider on their own.
export function waitingOnChecks(thread: RuntimeRun | undefined, timeout: number): boolean {
  return !!thread && thread.phase(timeout, false) === 'settled' && thread.phase(timeout) === 'executing' &&
    thread.pullRequests.some(p => p.watching) && thread.backgroundWork.length > 0 && thread.backgroundWork.every(b => b.kind === 'monitor');
}

// A run labels the delivery phase it is starting. Only the run prompt carries the job's phase key, so the key, not the caller's
// working directory or token, proves the mark is the run's own. The scheduler's clock stamps it; a repeated phase records nothing.
export function markPhase(store: Store, command: Extract<ControlCommand, { type: 'job-phase' }>): ControlResult {
  const { jobId, phaseKey, phase } = command;
  if (!(jobPhases as readonly unknown[]).includes(phase)) return { code: 1, data: { message: `Unknown phase ${String(phase).slice(0, 40)}; use one of ${jobPhases.join(', ')}` } };
  const job = typeof jobId === 'string' ? store.job(jobId, 'branch') : undefined, stored = job && store.phaseKey(job.id);
  const given = Buffer.from(typeof phaseKey === 'string' ? phaseKey : ''), expected = Buffer.from(stored ?? '');
  if (!stored || given.length !== expected.length || !timingSafeEqual(given, expected)) return { code: 1, data: { message: 'No run matches that job ID and phase key' } };
  if (job!.historyOnly || ['complete', 'dismissed'].includes(job!.state)) return { code: 1, data: { message: 'That run already finished' } };
  if (store.lastPhase(job!.id) === phase) return { code: 0, data: { jobId: job!.id, phase, unchanged: true } };
  store.record('job.phase', `${jobLabel(job!)} started ${phase}`, { phase, ticketKey: job!.ticketKey, projectId: job!.projectId }, job!.id);
  return { code: 0, data: { jobId: job!.id, phase } };
}

// Ask T3 to stop a run's thread; the next pass reconciles the job from T3.
export async function stopJob(store: Store, runtime: Runtime, jobId: string) {
  const job = store.job(jobId);
  if (!job || job.historyOnly || ['complete', 'dismissed'].includes(job.state)) throw new Error('That run is not active');
  try { await runtime.stop(job.threadId); }
  catch (error) { throw new Error(`Stop not confirmed: ${safeError(error)}`); }
  const current = store.job(job.id)!;
  current.reason = 'Stop requested from the web app; waiting for T3 to confirm'; store.save(current);
  store.record('job.stop', `${jobLabel(job)} stop requested`, { ticketKey: job.ticketKey, projectId: job.projectId }, job.id);
  return { ok: true, jobId: job.id };
}

// An operator's recovery for a run whose T3 thread was deleted: dismiss it only on T3's own answer that the thread is gone,
// optionally returning its ticket to the project's first ready status first. This applies to both seen and unseen jobs.
export async function dismissDeletedJob(c: Config, store: Store, runtime: Runtime, tracker: () => Promise<Tracker>, jobId: string, resetTicket = false) {
  const found = store.job(jobId);
  if (!found) throw new Error(`No run ${jobId}; check the run ID in Forge status`);
  return store.exclusive([`job:${jobId}`, ...found.taskId ? [`ticket:${found.taskId}`] : []], async () => {
    const job = store.job(jobId)!;
    if (job.state === 'dismissed') return { ok: true, jobId, alreadyDismissed: true };
    if (job.historyOnly || job.state === 'complete') throw new Error('That run already finished; there is nothing to dismiss');
    if (resetTicket && !job.taskId) throw new Error('--reset-ticket needs a ticket run; this run has no ticket');
    let missing: boolean;
    try { missing = await runtime.runMissing(job.threadId); }
    catch (error) { throw new Error(`T3 did not confirm the thread is deleted; nothing changed: ${safeError(error)}`); }
    if (!missing) throw new Error('T3 still has this run\'s thread; stop it with job-stop or settle it in T3');
    const ticket = resetTicket ? await returnTicketToReady(c, await tracker(), job) : undefined;
    await dismissJob(c, store, runtime, job, 'Dismissed by job-dismiss because its T3 thread was deleted', job.thread);
    return { ok: true, jobId, ...ticket ? { ticket } : {} };
  });
}
// The ticket goes back before the run is dismissed, so a failure leaves the run and its claim for a retry.
async function returnTicketToReady(c: Config, tracker: Tracker, job: Job, reason = 'Dismissed because its T3 thread was deleted') {
  const project = jobProject(c, job), ready = project.readyStatuses[0], key = job.ticketKey ?? job.taskId!;
  if (!(await tracker.columns(project.trackerProjectId)).some(column => column.slug === ready)) throw new Error(`${project.name} has no ${ready} column; fix its ready statuses before resetting ${key}`);
  const task = await tracker.task(job.taskId!, project.trackerProjectId);
  if (task.status === ready) return { key, status: ready, changed: false };
  if (task.status !== 'in_progress') throw new Error(`${key} is ${task.status}; --reset-ticket only returns an in_progress ticket`);
  // This run's own claim cannot predate it; an older claim belongs to another worker. A live claim may be a newer worker's,
  // and nothing proves it was the deleted run's, so only an expired claim is recovered.
  if (task.claim && Date.parse(task.claim.createdAt) < Date.parse(job.createdAt)) throw new Error(`${key} is claimed by ${task.claim.workerId}, which predates this run; ticket left unchanged`);
  if (task.claim && Date.parse(task.claim.expiresAt) > Date.now()) throw new Error(`${key} is claimed by ${task.claim.workerId} until ${task.claim.expiresAt}, which may not be this run; retry after it expires, or dismiss without --reset-ticket`);
  const requestId = stableRequestId(`t3-factory-job-dismiss:${job.id}:${task.id}:${task.version}`);
  try {
    // Without claims the status write is the only way back; a tracker without them reports no claim fields.
    if (tracker.recoverClaim && (task.claim || task.claimRequired)) {
      // Recovery reschedules to To do and lifts the expired claim; a worker cannot move a claimed ticket any other way.
      if (ready !== 'todo') throw new Error(`${key} has a worker claim, which only returns to todo, not ${ready}`);
      await tracker.recoverClaim(project.trackerProjectId, task.id, { ...task.claim ? { claimId: task.claim.id } : {}, reason: `Forge run ${job.id}: ${reason}`, reschedule: true, expectedVersion: task.version! }, requestId);
    } else await tracker.updateTicket(project.trackerProjectId, task.id, task.version!, { status: ready }, requestId);
  } catch (error) { throw new Error(`${key} was not reset; the run keeps its claim: ${safeError(error)}`); }
  const readback = await tracker.task(job.taskId!, project.trackerProjectId);
  if (readback.status !== ready) throw new Error(`${key} reads back as ${readback.status}, not ${ready}; the run keeps its claim`);
  return { key, status: ready, changed: true };
}
