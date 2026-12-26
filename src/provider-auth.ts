import { randomUUID } from 'node:crypto';
import { currentReport, jobProject, ticketClosed } from './completion.ts';
import { providerDisplayName, type Config } from './config.ts';
import { log, safeError } from './log.ts';
import { automationHold } from './policy.ts';
import type { Runtime, RuntimeProvider, RuntimeRun } from './runtime.ts';
import { assignedBranch, jobLabel, type Job, type Store } from './store.ts';
import type { Tracker } from './tracker.ts';

const prefix = 'providerAuth:';
const key = (driver: string, instance: string) => prefix + JSON.stringify([driver, instance]);
export const authHeld = (store: Store, driver: string, instance: string) => !!store.get(key(driver, instance));

// The hold outlives its jobs. A cached ready snapshot from before a turn failed cannot lift it.
interface Outage {
  providerDriver: string; instanceId: string; holdId: string; checkedAt: string; signedOut: boolean;
}
const signIn = (instance: string) => `Sign in to ${instance} in T3 to resume paused work`;

const healthy = (p: RuntimeProvider) => p.enabled && p.installed && p.status === 'ready' && p.auth?.status === 'authenticated';

// Share a single catalog read across failed turns and recovery, and alert once with the whole batch.
export function providerAuthPass(store: Store, runtime: Runtime) {
  const opened = new Map<string, { outage: Outage; jobs: string[] }>();
  const waiting: Job[] = [];
  let catalog: Promise<RuntimeProvider[]> | undefined;
  async function provider(instance: string) {
    catalog ??= runtime.providers().catch(error => {
      log('provider-auth-read-failed', { error: safeError(error) });
      return [];
    });
    return (await catalog).find(p => p.instanceId === instance);
  }

  async function pause(job: Job, run: RuntimeRun, canPause: boolean) {
    const turnId = run.latestTurnId, instanceId = run.providerInstanceId;
    const providerDriver = job.providerDriver;
    if (!turnId || !providerDriver || job.modelSelection?.instanceId !== instanceId) return false;
    if (job.authWait?.turnId === turnId) {
      if (job.state === 'waiting' && job.reason === signIn(instanceId)) waiting.push(job);
      return true;
    }
    if (!canPause || run.resumeBlocked || job.reason.startsWith('Stop requested')) return false;
    if (!run.turnFailed && store.turnOutcome(job.id, turnId) !== 'failed') return false;
    if (currentReport(job, run)) return false;
    const p = await provider(instanceId);
    if ((p && p.driver !== providerDriver) || currentReport(job, run)) return false;
    const signedOut = p?.auth?.status === 'unauthenticated';
    if (!run.authFailure && !signedOut) return false;
    const id = key(providerDriver, instanceId);
    const saved = store.get(id);
    const outage: Outage = saved ? JSON.parse(saved) : {
      providerDriver, instanceId, holdId: `${providerDriver}:${instanceId}:${randomUUID()}`, checkedAt: p?.checkedAt ?? new Date().toISOString(), signedOut,
    };
    if (!saved) {
      store.set(id, JSON.stringify(outage));
      opened.set(id, { outage, jobs: [] });
    }
    opened.get(id)?.jobs.push(job.ticketKey ?? jobLabel(job) + ' ' + job.id);
    job.authWait = { turnId, holdId: outage.holdId, branch: run.branch, worktreePath: run.worktreePath };
    job.state = 'waiting';
    job.reason = signIn(instanceId);
    waiting.push(job);
    return true;
  }

  async function finish(c: Config, tracker: Tracker) {
    for (const { outage, jobs } of opened.values()) {
      const { providerDriver, instanceId, holdId } = outage;
      store.record('provider.auth_expired', signIn(`${providerDisplayName(providerDriver)} (${instanceId})`), {
        providerDriver, instanceId, holdId, jobs: jobs.sort(), state: 'held',
        reason: outage.signedOut ? 'T3 reports the provider is signed out' : 'The provider rejected authentication during a turn',
      });
    }
    for (const raw of store.values(prefix)) {
      const outage: Outage = JSON.parse(raw);
      const { providerDriver, instanceId, holdId } = outage, id = key(providerDriver, instanceId);
      if (opened.has(id)) continue;
      const p = await provider(instanceId);
      if (store.get(id) !== raw || !p || p.driver !== providerDriver) continue;
      if (p.auth?.status === 'unauthenticated' && !outage.signedOut) {
        store.set(id, JSON.stringify({ ...outage, signedOut: true }));
      }
      if (!healthy(p)) continue;
      if (!outage.signedOut && !(Date.parse(p.checkedAt ?? '') > Date.parse(outage.checkedAt))) continue;
      store.delete(id);
      store.record('provider.auth_restored', `${instanceId} signed in`, { providerDriver, instanceId, holdId });
    }
    for (const job of waiting) {
      if (job.authResumeAttempted || authHeld(store, job.providerDriver!, job.modelSelection!.instanceId)) continue;
      const health = await provider(job.modelSelection!.instanceId);
      if (!health || health.driver !== job.providerDriver || !healthy(health)) continue;
      await store.exclusive([`job:${job.id}`], () => resume(c, store, runtime, tracker, job));
    }
  }
  return { pause, finish };
}

async function resume(c: Config, store: Store, runtime: Runtime, tracker: Tracker, paused: Job) {
  if (!runtime.wakeRun) return;
  const instance = paused.modelSelection!.instanceId;
  try {
    const project = jobProject(c, paused);
    if (!project.enabled) return;
    if (paused.taskId) {
      const task = await tracker.task(paused.taskId, project.trackerProjectId);
      if (task.archived || automationHold(task) || ticketClosed(project, task, false)) return;
    }
    const run = (await runtime.snapshot(false, true)).runs.find(r => r.id === paused.threadId);
    const job = store.job(paused.id, 'branch');
    const branch = job && assignedBranch(job);
    if (!job || job.state !== 'waiting' || job.reason !== signIn(instance) || job.authResumeAttempted ||
        job.authWait?.holdId !== paused.authWait!.holdId || authHeld(store, paused.providerDriver!, instance) ||
        !run || run.latestTurnId !== job.authWait.turnId || run.providerInstanceId !== instance || run.modelProviderId !== instance ||
        run.branch !== job.authWait.branch || run.worktreePath !== job.authWait.worktreePath ||
        (branch !== undefined && run.branch !== branch) ||
        run.phase() !== 'settled' || run.pendingInput || run.hasActiveRun || run.hasQueuedWork || run.backgroundWork.some(b => b.kind !== 'monitor') ||
        run.archivedAt || run.settlement === 'settled' || run.resumeBlocked || currentReport(job, run)) return;
    // Save before submitting. A dropped reply, stale shell or another failed retry must never create a loop.
    const messageId = randomUUID();
    job.authResumeAttempted = true;
    job.automationMessageIds = [...(job.automationMessageIds ?? []), messageId];
    job.reason = 'Provider sign-in restored. Resume not confirmed. Inspect in T3';
    store.save(job);
    await runtime.wakeRun(job.threadId, messageId,
      'Forge detected restored provider sign-in. Continue the same assigned job in this thread. Preserve all holds, approval requirements and ownership checks.');
    const current = store.job(job.id, 'branch')!;
    if (current.reason !== job.reason || current.state !== 'waiting') return;
    current.state = 'running';
    current.reason = 'Provider sign-in restored. Resume requested in T3';
    current.resumedAt = new Date().toISOString();
    store.save(current);
  } catch (error) {
    log('provider-auth-resume-failed', { jobId: paused.id, error: safeError(error) });
  }
}
