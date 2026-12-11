import { ReadContext, independentOperation, waitFor, readAll, readContext, readPhase, readFailure, backgroundCheckpoint, backgroundRead } from './read-context.ts';
export { readAll } from './read-context.ts';
import { inboxes, triageDoctor, type TriageRow } from './triage.ts';
import { inspectWorkspace, removeWorkspace, processWorkspaces, reapOrphans, dirtyEntries, canonicalPath, worktrees, availableBytes } from './workspace.ts';
// Cleanup builds on this module; the cycle is safe because neither module calls the other while loading.
import { reclaimUnusedWorkspace } from './cleanup.ts';
import { formatBytes, githubRepoPattern } from '../web/lib/format.js';
import { readFileSync, existsSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { automationHold, taskDifficulty, taskHold } from './policy.ts';
import { openRuntime, DEFAULT_MONITORING_TIMEOUT_MINUTES, type Runtime, type RuntimeRun, type RuntimeSnapshot, type RuntimeProvider } from './runtime.ts';
import { TicketNotFound, epicCatalog, listTickets, relationsSchema, stableRequestId, type Ticket, type Epic, type Tracker } from './tracker.ts';
import { openTracker } from './trackers.ts';
import { subagentDescendants, ticketDifficulty, ticketLabelRank, branchKind, compareTicketPriority, mentionsTicket, threadsReferencingTicket, selectTicket, queueOrder, acceptsDifficulty, selectAssignment, type Candidate, type TicketPriority } from './policy.ts';
import { Store, assignedBranch, jobLabel, planTickets, cleanupActionPending, type Job, type Plan, type PlanTicket, type Decision, type TicketLaunchBlock } from './store.ts';
import { promptFor } from './prompts.ts';
import { loadConfig, overridableLimits, providerDisplayName, providerKey, providerMeta, SUPPORTED_DRIVERS, SUPPORTED_PROVIDERS, type Config, type OverridableLimit, type OverrideLimits, type Project, type ProviderConfigKey, type DispatchProvider } from './config.ts';

import { modelQuota, liveModelQuota, readModelQuota, readModelQuotas } from './models.ts';
import { startedTickets, projectUnavailable, sessionTicketMetadata, sessionTicketStatus } from './session-tickets.ts';
import { pullRequestsSchema, type GitHub } from './github-client.ts';
import { redactTokens } from './tokens.ts';

const exec = promisify(execFile);
// Blocked cleanups wait for something outside the scheduler to change, so retrying every cycle only repeats their cost.
const CLEANUP_RETRY_MINUTES = 15;
// An unrecorded or unreadable block time retries now.
const cleanupDue = (job: Job) => !(Date.now() - Date.parse(job.workspaceCleanupBlockedAt ?? '') < CLEANUP_RETRY_MINUTES * 60_000);
const cleanupPending = (job: Job) => (job.state === 'complete' || job.state === 'dismissed' || !!job.workspaceCleanup) && !job.workspaceCleanedAt && cleanupDue(job);
const reportSchema = z.object({
  jobId: z.string(), status: z.enum(['complete', 'awaiting-human', 'no-work']), reason: z.string(),
  prUrls: z.array(z.url()).default([]), createdTaskIds: z.array(z.string()).default([]),
  supersededBy: z.url().optional(),
  // Repair runs name the failed jobs of their run they repaired and those they left for a person.
  repairedJobs: z.array(z.string()).default([]), unrepairedJobs: z.array(z.string()).default([]),
  // An upstream review that covered a different range than it was given names it.
  range: z.object({ base: z.string().min(1), candidate: z.string().min(1) }).strict().optional(),
}).strict();
function projectFor(c: Config, job: Job): Project {
  const p = c.projects.find(p => p.trackerProjectId === job.projectId);
  if (!p) throw new Error(`Keep project ${job.projectId} configured while its jobs are unfinished; disable it instead of removing it`);
  return p;
}
/** `T3_FACTORY_LOG_VERBOSE=1` also logs every operation, every pass and decisions that changed nothing. */
export const verboseLog = () => process.env.T3_FACTORY_LOG_VERBOSE === '1';
// Outcomes that start, change and fail nothing; known holds and reasons a quiet pass reports per stream, model and dispatch.
const QUIET = new Set(['disabled', 'plans-checked', 'watching-streams', 'autonomous-job-running', 'no-eligible-ticket', 'no-eligible-model', 'label-limit', 'difficulty-limit', 'needs-classification',
  'waiting-for-idle', 'provider-running', 'provider-disabled', 'quota-exhausted', 'quota-budget', 'quota-reserve', 'personal-provider-running', 'personal-provider-recently-active']);
type Outcome = { reason?: unknown; streams?: unknown; dispatches?: unknown };
/** A pass that ends here decides the same again until its inputs change or a time policy's deadline passes. Any error or unknown reason is not quiet. */
export function quietDecision(d: Outcome): boolean {
  const streams = (d.streams ?? []) as { reason: string; models?: { reason: string }[] }[];
  const held = (reason: string) => reason === 'ready' || QUIET.has(reason); // a ready model or stream that had nothing to start
  return QUIET.has(String(d.reason)) && streams.every(s => held(s.reason) && (s.models ?? []).every(m => held(m.reason))) && ((d.dispatches ?? []) as Outcome[]).every(quietDecision);
}
export function log(event: string, fields: Record<string, unknown> = {}) {
  if (event === 'decision') {
    if (!fields.dryRun && !verboseLog() && quietDecision(fields)) return;
    const streams = fields.streams as { driver: string; reason: string }[] | undefined, skipped = fields.skipped as { key: string; reason: string }[] | undefined;
    fields = { reason: fields.reason, at: fields.at, ticket: fields.ticket, jobId: fields.jobId, threadId: fields.threadId, message: fields.message,
      eligible: fields.eligible, streams: streams?.map(({ driver, reason }) => ({ driver, reason })), skippedCount: skipped?.length,
      skipped: skipped?.slice(0, 5).map(({ key, reason }) => ({ key, reason })), triageSandbox: fields.triageSandbox,
      dryRun: fields.dryRun, wouldStart: fields.wouldStart, wouldWait: fields.wouldWait };
  }
  console.log(redactTokens(JSON.stringify({ time: new Date().toISOString(), event, ...fields })));
}
export function safeError(error: unknown): string {
  // Read only diagnostic fields, never headers, bodies, stacks or socket/SDK objects.
  const redact = (text: string) => redactTokens(text).replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, '[redacted URL]')
    .replace(/(?:Bearer\s+|sk-)[^\s"']+/gi, '[redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|wsTicket|token|password|secret)["']?\s*[:=]\s*)(["']?)[^&\s"']+\2/gi, '$1$2[redacted]$2');
  const parts: string[] = [], seen = new Set<unknown>();
  let value = error;
  for (let depth = 0; depth < 4 && !seen.has(value); depth++) {
    seen.add(value);
    if (value === null || typeof value !== 'object') { parts.push(redact(String(value)).slice(0, 180)); break; }
    const fields = value as Record<string, unknown>;
    const type = value instanceof Error ? value.name === 'Error' ? undefined : value.name : fields._tag;
    const code = typeof fields.code === 'string' || typeof fields.code === 'number' ? `[${fields.code}]` : undefined;
    const message = value instanceof Error ? value.message : fields.message ?? fields.detail;
    const text = [type, code, message].filter(v => typeof v === 'string' && v).join(': ') || 'Unknown error';
    parts.push(redact(text).slice(0, 180));
    if (fields.cause === undefined) break;
    value = fields.cause;
  }
  const read = readFailure(error), prefix = read ? `${read.stage} failed after ${read.elapsedMs}ms: ` : '';
  return (prefix + parts.join('; caused by ')).slice(0, 800);
}
async function git(path: string, args: string[], signal?: AbortSignal): Promise<string> {
  return readPhase('git.read', async scoped => (await exec('git', ['-C', path, ...args], { timeout: 20_000, maxBuffer: 2_000_000, signal: signal && scoped ? AbortSignal.any([signal, scoped]) : signal ?? scoped })).stdout.trim());
}
async function gh(args: string[]): Promise<unknown> {
  return readPhase('github.read', async signal => JSON.parse((await exec('gh', args, { timeout: 30_000, maxBuffer: 3_000_000, signal })).stdout));
}
const releasesSchema = z.array(z.object({ tagName: z.string().min(1), publishedAt: z.string() }));
const comparisonSchema = z.object({ data: z.object({ repository: z.record(z.string(), z.object({ compare: z.object({
  status: z.enum(['AHEAD', 'BEHIND', 'DIVERGED', 'IDENTICAL']), baseTarget: z.object({ oid: z.string() }), headTarget: z.object({ oid: z.string() }),
}).nullable() }).nullable()).nullable() }) });
const relation = { BEHIND: 'forward', AHEAD: 'behind', IDENTICAL: 'identical', DIVERGED: 'diverged' } as const;
// Where each release stands relative to the reviewed watermark, by the commits both resolve to, in one GraphQL read.
// Each release tag is the comparison's base and the watermark its head, so the watermark can also be a commit ID.
async function compareReleases(repo: string, watermark: string, tags: string[]) {
  const [owner, name] = repo.split('/'), vars = tags.map((_, i) => `, $c${i}: String!`).join('');
  const refs = tags.map((_, i) => `c${i}: ref(qualifiedName: $c${i}) { compare(headRef: $base) { status baseTarget { oid } headTarget { oid } } }`).join(' ');
  const query = `query($owner: String!, $name: String!, $base: String!${vars}) { repository(owner: $owner, name: $name) { ${refs} } }`;
  const reply = await backgroundRead(() => gh(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `base=${watermark}`, ...tags.flatMap((tag, i) => ['-f', `c${i}=refs/tags/${tag}`])]))
    .catch((error: any) => { throw new Error(`GitHub could not compare ${repo} releases with ${watermark}: ${String(error?.stderr ?? '').trim() || safeError(error)}`); });
  const repository = comparisonSchema.parse(reply).data.repository;
  return tags.map((tag, i) => {
    const compare = repository?.[`c${i}`]?.compare;
    if (!compare) throw new Error(`GitHub could not compare ${tag} with ${watermark}`);
    return { tag, relation: relation[compare.status], baseCommit: compare.headTarget.oid, candidateCommit: compare.baseTarget.oid };
  });
}
// Bounded work that goes ahead of tickets and does not wait for idle time: an upstream review or a CI repair.
export type PendingReview = { project: Project; upstream: NonNullable<Job['upstream']>; repair?: never; reconcile?: never } | { project: Project; repair: NonNullable<Job['repair']>; upstream?: never; reconcile?: never }
  // A reconcile the owner started for one ticket that cannot launch normally.
  | { project: Project; reconcile: NonNullable<Job['reconcile']> & { taskId: string; ticketKey: string; labels: string[] }; upstream?: never; repair?: never };
// Each watched repository yields at most one review: from its last reviewed release to the newest release that strictly descends from it.
// Releases at, behind or diverged from the watermark are skipped whenever they were published; a refresh caches the verified range for its base.
// GitHub is read at most every checkMinutes (the upstream's own, else upstream.checkMinutes); a repository with an unfinished review is not read at all.
// refresh=false (dry runs, doctor and manual starts) reads only the cached range and writes nothing.
type Watched = Project['upstreams'][number];
type ForwardRange = { base: string; candidate: string; baseCommit: string; candidateCommit: string };
// The single reading of a watched repository's stored state; dispatch and status both use it.
function releaseState(project: Project, watched: Watched, store: Store, jobs: Job[]) {
  const owned = jobs.filter(j => j.upstream?.repo === watched.repo);
  const reviewing = owned.some(j => !['complete', 'dismissed'].includes(j.state));
  const reviewed = store.get(`upstreamReviewed:${watched.repo}`) ?? watched.firstBase, latest = store.get(`upstreamLatest:${watched.repo}`);
  // Only a range verified from the current watermark counts; a range cached before verification existed is not JSON and never counts.
  let candidate: ForwardRange | undefined;
  try { candidate = JSON.parse(store.get(`upstreamCandidate:${watched.repo}`) || 'null') ?? undefined; } catch { candidate = undefined; }
  if (candidate?.base !== reviewed) candidate = undefined;
  // A candidate that already had a review, even one dismissed by settling it, is never dispatched again.
  const due = project.enabled && !reviewing && !!candidate && !owned.some(j => j.upstream!.candidate === candidate.candidate);
  return { reviewing, reviewed, latest, candidate, due };
}
export async function pendingReviews(c: Config, store: Store, jobs: Job[], now = Date.now(), refresh = true): Promise<PendingReview[]> {
  const watched = c.projects.filter(project => project.enabled).flatMap(project => project.upstreams.map(watched => ({ project, watched })));
  const pending = await readAll(watched.map(async ({ project, watched }): Promise<PendingReview | undefined> => {
    await backgroundCheckpoint();
    const state = releaseState(project, watched, store, jobs);
    if (state.reviewing) return undefined;
    const checkedKey = `upstreamCheckedAt:${watched.repo}`, errorKey = `upstreamCheckError:${watched.repo}`;
    if (refresh && now - Number(store.get(checkedKey) ?? 0) >= (watched.checkMinutes ?? c.upstream!.checkMinutes) * 60_000) {
      store.set(checkedKey, String(now)); // A failed read also waits checkMinutes before retrying.
      try {
        // gh excludes drafts (which have no publish date) and skipped pre-releases before its limit, so they cannot hide a release.
        const releases = releasesSchema.parse(await backgroundRead(() => gh(['release', 'list', '--repo', watched.repo, '--limit', '30', '--exclude-drafts', ...watched.prereleases ? [] : ['--exclude-pre-releases'], '--json', 'tagName,publishedAt'])))
          .toSorted((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
        if (releases[0]) store.set(`upstreamLatest:${watched.repo}`, releases[0].tagName);
        const tags = releases.map(r => r.tagName).filter(tag => tag !== state.reviewed);
        const compared = tags.length ? await compareReleases(watched.repo, state.reviewed, tags) : [];
        // Publication date orders only the strict descendants; a diverged release that would have been newer is reported.
        const next = compared.findIndex(r => r.relation === 'forward'), found = compared[next];
        const diverged = compared.slice(0, next < 0 ? undefined : next).filter(r => r.relation === 'diverged').map(r => r.tag);
        store.set(`upstreamCandidate:${watched.repo}`, found ? JSON.stringify({ base: state.reviewed, candidate: found.tag, baseCommit: found.baseCommit, candidateCommit: found.candidateCommit } satisfies ForwardRange) : '');
        store.set(errorKey, diverged.length ? `Not reviewed: ${diverged.join(', ')} diverged from ${state.reviewed}` : '');
      } catch (error) { store.set(errorKey, safeError(error)); log('upstream-check-failed', { repo: watched.repo, reason: safeError(error) }); }
    }
    const { candidate, due } = releaseState(project, watched, store, jobs);
    return due ? { project, upstream: { name: watched.name, repo: watched.repo, ...candidate! } } : undefined;
  }));
  return pending.filter((row): row is PendingReview => !!row);
}
// The watermark moves only over a forward range that was reviewed: the dispatched range when the scheduler verified it,
// or the range the report names instead, which must start at the watermark and is verified now.
async function reviewedCandidate(job: Job, report: z.infer<typeof reportSchema>): Promise<string | undefined> {
  const u = job.upstream!, range = report.range ?? u;
  if (range.base !== u.base) throw new Error(`Upstream review reported ${range.base}..${range.candidate}, which does not start at the watermark ${u.base}`);
  if (!report.range && u.candidateCommit) return u.candidate;
  const [compared] = await compareReleases(u.repo, range.base, [range.candidate]);
  if (compared.relation === 'forward') return range.candidate;
  log('upstream-range-not-forward', { jobId: job.id, repo: u.repo, base: range.base, candidate: range.candidate, relation: compared.relation });
  return undefined;
}

// CI repair --------------------------------------------------------------------------------------
// Each watched workflow's newest run on the base branch. A finished run's conclusion is its result, except a
// cancelled or skipped one, which a newer push superseded: the state stays what the last result said.
const FAILED = ['failure', 'timed_out', 'startup_failure'];
const RESULTS = ['success', ...FAILED];
// ponytail: T3 events can wake a pass every few milliseconds; an unfinished run is read at most this often.
const FOLLOW_SECONDS = 15;
const runListSchema = z.array(z.object({ databaseId: z.number(), status: z.string(), conclusion: z.string(), headSha: z.string(), url: z.string(), createdAt: z.string(), updatedAt: z.string() }));
type WorkflowRun = { id: number; status: string; conclusion: string; sha: string; url: string; createdAt: string; failedJobs?: string[] };
interface WorkflowWatch { checkedAt?: number; error?: string; following?: WorkflowRun | null; finished?: WorkflowRun | null; passedAt?: string | null }
type RepairJobs = Pick<Job, 'id' | 'kind' | 'projectId' | 'repair' | 'state' | 'completedAt' | 'dismissedAt'>[];
const watchKey = (project: Project, workflow: string) => `repairWatch:${project.trackerProjectId}:${workflow}`;
const readWatch = (store: Store, project: Project, workflow: string): WorkflowWatch => JSON.parse(store.get(watchKey(project, workflow)) ?? '{}');
// The single reading of a watched workflow's stored state against the repair rules; dispatch and status both use it.
function repairState(c: Config, project: Project, workflow: string, store: Store, jobs: RepairJobs, now = Date.now()) {
  const watch = readWatch(store, project, workflow);
  const owned = jobs.filter(j => j.kind === 'repair' && j.projectId === project.trackerProjectId && j.repair?.workflow === workflow);
  const active = owned.some(j => !['complete', 'dismissed'].includes(j.state));
  const ended = (j: typeof owned[number]) => Date.parse(j.completedAt ?? j.dismissedAt ?? '') || 0;
  const last = owned.filter(ended).toSorted((a, b) => ended(b) - ended(a))[0];
  const cooldownEndsAt = last ? ended(last) + c.repair.cooldownMinutes * 60_000 : 0;
  const run = watch.finished;
  // The same failure a repair just gave up on: every failed job was reported unrepaired, and nothing has passed since.
  const gaveUp = !!last?.repair?.unrepaired?.length && !!run?.failedJobs?.length && run.failedJobs.every(name => last.repair!.unrepaired!.includes(name))
    && !(Date.parse(watch.passedAt ?? '') > ended(last));
  const hold = !run || !FAILED.includes(run.conclusion) ? null : !c.repair.enabled ? 'Repairs are paused' : !project.enabled ? 'Project is off'
    : watch.error ? 'The last read failed; the newest result is unknown' : active ? 'A repair is running' : cooldownEndsAt > now ? 'Cooling down' : (watch.checkedAt ?? 0) < cooldownEndsAt ? 'Waiting for a read after the cooldown' : owned.some(j => j.repair!.runId === run.id) ? 'This run already had a repair'
    : gaveUp ? 'The last repair could not repair these jobs' : !run.failedJobs ? 'Failed jobs not read yet' : null;
  return { watch, active, last, cooldownEndsAt, due: !!run && FAILED.includes(run.conclusion) && !hold, hold };
}
async function readWorkflow(project: Project, workflow: string, previous: WorkflowWatch, now: number): Promise<WorkflowWatch> {
  const runs = runListSchema.parse(await backgroundRead(() => gh(['run', 'list', '--repo', project.githubRepo, '--workflow', workflow, '--branch', project.baseBranch, '--limit', '20', '--json', 'databaseId,status,conclusion,headSha,url,createdAt,updatedAt'])))
    .toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const record = (r: typeof runs[number]): WorkflowRun => ({ id: r.databaseId, status: r.status, conclusion: r.conclusion, sha: r.headSha, url: r.url, createdAt: r.createdAt });
  const newest = runs[0], result = runs.find(r => r.status === 'completed' && RESULTS.includes(r.conclusion));
  let finished = result ? record(result) : previous.finished ?? null;
  if (finished && FAILED.includes(finished.conclusion)) {
    finished.failedJobs = previous.finished?.id === finished.id ? previous.finished.failedJobs : undefined;
    if (!finished.failedJobs) {
      const detail = z.object({ jobs: z.array(z.object({ name: z.string(), conclusion: z.string() })) }).parse(await backgroundRead(() => gh(['run', 'view', String(finished!.id), '--repo', project.githubRepo, '--json', 'jobs'])));
      finished.failedJobs = detail.jobs.filter(j => FAILED.includes(j.conclusion)).map(j => j.name);
    }
  }
  const passed = runs.filter(r => r.status === 'completed' && r.conclusion === 'success').map(r => r.updatedAt).toSorted().at(-1);
  return { checkedAt: now, following: newest && newest.status !== 'completed' ? record(newest) : null, finished, passedAt: [passed, previous.passedAt].filter(Boolean).toSorted().at(-1) ?? null };
}
// Reads a watched workflow while its newest run is unfinished, on the first pass after one of the scheduler's own pull
// requests is verified merged into the project's base branch, when a cooldown has just ended, and otherwise every repair.checkMinutes.
// refresh=false (dry runs and doctor) reads only the stored state and writes nothing.
export async function pendingRepairs(c: Config, store: Store, jobs: RepairJobs, now = Date.now(), refresh = true): Promise<PendingReview[]> {
  const watched = c.projects.filter(project => project.enabled).flatMap(project => project.repairWorkflows.map(workflow => ({ project, workflow })));
  const pending = await readAll(watched.map(async ({ project, workflow }): Promise<PendingReview | undefined> => {
    await backgroundCheckpoint();
    const watch = readWatch(store, project, workflow), checkedAt = watch.checkedAt ?? 0;
    const { cooldownEndsAt } = repairState(c, project, workflow, store, jobs, now);
    const expected = Date.parse(store.get(`repairExpect:${project.trackerProjectId}`) ?? '') || 0;
    // A failed read holds admission (see repairState) and is retried on the next pass.
    const due = !checkedAt || ((!!watch.following || !!watch.error) && now - checkedAt >= FOLLOW_SECONDS * 1000) || expected > checkedAt
      || (checkedAt < cooldownEndsAt && cooldownEndsAt <= now) || now - checkedAt >= c.repair.checkMinutes * 60_000;
    if (refresh && due) {
      try { store.set(watchKey(project, workflow), JSON.stringify(await readWorkflow(project, workflow, watch, now))); }
      catch (error) {
        store.set(watchKey(project, workflow), JSON.stringify({ ...watch, checkedAt: now, error: safeError(error) }));
        log('repair-check-failed', { repo: project.githubRepo, workflow, reason: safeError(error) });
      }
    }
    const state = repairState(c, project, workflow, store, jobs, now), run = state.watch.finished;
    return state.due && run ? { project, repair: { workflow, runId: run.id, runUrl: run.url, sha: run.sha, failedJobs: run.failedJobs ?? [] } } : undefined;
  }));
  return pending.filter((row): row is PendingReview => !!row);
}
function pullRequestRef(url: string) {
  const parsed = new URL(url);
  if (parsed.origin !== 'https://github.com' || parsed.username || parsed.password) return;
  const match = /^\/([^/]+\/[^/]+)\/pull\/(\d+)$/i.exec(parsed.pathname);
  if (match && githubRepoPattern.test(match[1])) return { repo: match[1].toLowerCase(), number: match[2] };
}
async function readMergedPullRequest(project: Project, ref: ReturnType<typeof pullRequestRef>, allowSupporting = false) {
  const primary = ref?.repo === project.githubRepo.toLowerCase();
  if (!ref) throw new Error('Completion report PR is not a GitHub pull request URL');
  if (!primary && !allowSupporting) throw new Error('Completion report PR belongs to the wrong repository');
  const pr = z.object({
    state: z.enum(['OPEN', 'CLOSED', 'MERGED']), baseRefName: z.string(), headRefName: z.string().min(1).optional(),
    mergeCommit: z.object({ oid: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/) }).nullable(),
  }).parse(await gh(['pr', 'view', ref.number, '--repo', primary ? project.githubRepo : ref.repo, '--json', 'state,baseRefName,headRefName,mergeCommit']));
  if (pr.state !== 'MERGED' || !pr.mergeCommit) {
    throw new Error(`Completion report PR is not merged${primary ? '' : `: ${ref.repo}#${ref.number}`}`);
  }
  if (primary && pr.baseRefName !== project.baseBranch) throw new Error('Completed PR targets the wrong release branch');
  return { headBranch: pr.headRefName, mergeCommit: pr.mergeCommit.oid };
}
async function verifyMerged(project: Project, urls: string[], allowSupporting = false) {
  const refs = urls.map(pullRequestRef);
  if (allowSupporting && !refs.some(ref => ref?.repo === project.githubRepo.toLowerCase())) {
    throw new Error(`Completion report must include a PR in ${project.githubRepo}`);
  }
  for (const ref of refs) await readMergedPullRequest(project, ref, allowSupporting);
}
async function released(project: Project, head: string, release = `refs/remotes/origin/${project.baseBranch}`, signal?: AbortSignal): Promise<boolean> {
  const repo = project.repoPath;
  if (await git(repo, ['merge-base', '--is-ancestor', head, release], signal).then(() => true, () => false)) return true;
  // A squash merge leaves no ancestry. The branch's whole tree committed once onto its merge base has the same
  // patch-id as the squash commit, so `git cherry` can find it in the release branch.
  try {
    const base = await git(repo, ['merge-base', head, release], signal);
    const tree = await git(repo, ['rev-parse', `${head}^{tree}`], signal);
    if (tree === await git(repo, ['rev-parse', `${base}^{tree}`], signal)) return true;
    const squashed = await git(repo, ['-c', 'user.name=t3-factory', '-c', 'user.email=cleanup@t3-factory.invalid', 'commit-tree', tree, '-p', base, '-m', 'squash-merge check'], signal);
    const cherry = await git(repo, ['cherry', release, squashed, base], signal);
    return cherry.split('\n').filter(Boolean).every(line => line.startsWith('-'));
  } catch { return false; }
}
// Verify against the remote release tip without mutating branch refs or trusting an old tracking ref.
async function remoteReleaseTip(project: Project, signal?: AbortSignal): Promise<string> {
  const ref = `refs/heads/${project.baseBranch}`;
  const remote = await git(project.repoPath, ['ls-remote', '--exit-code', 'origin', ref], signal);
  const fields = remote.split(/\s+/);
  if (fields.length !== 2 || fields[1] !== ref || !/^[a-f0-9]{40,64}$/.test(fields[0])) throw new Error('Remote release branch could not be verified');
  // The tip is only comparable once its commit is local.
  if (!await git(project.repoPath, ['cat-file', '-e', `${fields[0]}^{commit}`], signal).then(() => true, () => false)) await git(project.repoPath, ['fetch', '--quiet', 'origin', ref], signal);
  return fields[0];
}
export async function verifyReleasedWorkspaceHead(project: Project, head: string, signal?: AbortSignal): Promise<string> {
  const tip = await remoteReleaseTip(project, signal);
  if (!await released(project, head, tip, signal)) throw new Error('Workspace HEAD is not verified merged into the remote release branch');
  return tip;
}
async function branchTip(project: Project, branch: string): Promise<string> {
  return git(project.repoPath, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]).catch(() => '');
}
// Every commit a ref has pointed at, newest first; empty when Git keeps no reflog for it.
async function refHistory(path: string, ref: string): Promise<string[]> {
  return (await git(path, ['reflog', 'show', '--format=%H', ref]).catch(() => '')).split('\n').filter(Boolean);
}
// Only the creation commit or a verified independent merge can be the final head or a released reflog entry.
async function untouchedHead(project: Project, branch: string, worktreePath?: string | null, supersession?: { head: string; tip: string }): Promise<string> {
  const history = await refHistory(project.repoPath, `refs/heads/${branch}`), created = history.at(-1);
  if (!created) return '';
  const tips = [await branchTip(project, branch)];
  // A leftover directory without its .git link is no checkout; only the branch refs can speak for it.
  if (worktreePath && existsSync(join(worktreePath, '.git'))) { tips.push(await git(worktreePath, ['rev-parse', 'HEAD'])); history.push(...await refHistory(worktreePath, 'HEAD')); }
  const expected = supersession?.head ?? created;
  if (!tips.every(head => head === expected) || !await released(project, created, supersession?.tip)) return '';
  for (const head of new Set(history)) {
    if (head !== created && head !== supersession?.head && await released(project, head, supersession?.tip)) return '';
  }
  return expected;
}
// A delivered ticket is closed in a done status. One closed without delivery may also be cancelled (a duplicate,
// superseded, or cancelled by the owner) whatever the project's done statuses say.
const ticketClosed = (project: Project, task: Ticket, delivered: boolean) => project.doneStatuses.includes(task.status) || !delivered && task.status === 'cancelled';
// A hold is unfinished work, even when the agent removed the ticket from the ready queue.
// A reconcile that cleared abandoned leftovers leaves its ticket open so it can start again.
async function verifyClosedWithoutDelivery(project: Project, task: Ticket, job: Job, thread: RuntimeRun, mayStayOpen: boolean, supersededBy?: string) {
  if ((!mayStayOpen || supersededBy) && !ticketClosed(project, task, false)) {
    throw new Error('Ticket remains unfinished; keep this job awaiting-human until the blocker is resolved');
  }
  const unmerged = new Error('Unmerged work remains; deliver it through a PR or report awaiting-human');
  const branch = assignedBranch(job), worktree = thread.worktreePath && existsSync(thread.worktreePath) ? thread.worktreePath : null;
  if (worktree && (await git(worktree, ['status', '--porcelain']) || await git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']) !== branch)) throw unmerged;
  if (!branch || !await branchTip(project, branch)) throw new Error('Workspace head cannot be verified; inspect the work in T3 or report awaiting-human');
  let supersession: { head: string; tip: string } | undefined;
  if (supersededBy) {
    const pr = await readMergedPullRequest(project, pullRequestRef(supersededBy));
    if (!pr.headBranch || pr.headBranch === branch) throw new Error('Superseding PR must come from a different branch');
    const head = pr.mergeCommit, tip = await remoteReleaseTip(project);
    if (!await git(project.repoPath, ['merge-base', '--is-ancestor', head, tip]).then(() => true, () => false)) {
      throw new Error('Superseding PR merge commit is not on the release branch');
    }
    supersession = { head, tip };
  }
  if (!await untouchedHead(project, branch, worktree, supersession)) throw unmerged;
}
// A report describes the current wait unless it is an awaiting-human report answered since it was written.
function currentReport(job: Job, t: RuntimeRun): boolean {
  if (!existsSync(job.reportPath)) return false;
  const answeredAt = Math.max(0, ...[job.resumedAt, t.latestUserMessageAt].map(at => Date.parse(at ?? '') || 0));
  if (statSync(job.reportPath).mtimeMs > answeredAt) return true;
  try { return JSON.parse(readFileSync(job.reportPath, 'utf8')).status !== 'awaiting-human'; } catch { return true; }
}
class MissingCompletionReport extends Error {}
function waitForReport(job: Job, thread: RuntimeRun, store: Store, error: unknown) {
  job.state = 'waiting';
  job.reason = safeError(error);
  if (error instanceof MissingCompletionReport) {
    job.reportMissing = true;
    const outcome = thread.latestTurnId && store.turnOutcome(job.id, thread.latestTurnId);
    if (outcome) job.reason = `T3 turn ${outcome} without a completion report; inspect in T3`;
  }
}
export function readCompletionReport(job: Job) {
  if (!existsSync(job.reportPath)) throw new MissingCompletionReport('Turn ended without a completion report; inspect in T3');
  const report = reportSchema.parse(JSON.parse(readFileSync(job.reportPath, 'utf8')));
  if (report.jobId !== job.id) throw new Error('Completion report job ID mismatch');
  return report;
}
export async function verifyCompletionReport(c: Config, tracker: Tracker, job: Job, t: RuntimeRun, report: z.infer<typeof reportSchema>) {
  const project = projectFor(c, job);
  const ticketJob = job.kind === 'ticket' || job.kind === 'reconcile';
  if (report.supersededBy && (!ticketJob || report.status !== 'no-work' || report.prUrls.length)) {
    throw new Error('Superseding PR evidence requires a ticket no-work report with empty prUrls');
  }
  if (ticketJob) {
    if (report.status !== 'complete' && report.prUrls.length) throw new Error('Ticket cannot finish as no-work');
    const task = await tracker.task(job.taskId!, project.trackerProjectId);
    if (!report.prUrls.length) await verifyClosedWithoutDelivery(project, task, job, t, job.kind === 'reconcile', report.supersededBy);
    else {
      if (!ticketClosed(project, task, true)) throw new Error('Ticket not yet verified Done in Kanvil');
      await verifyMerged(project, report.prUrls, true);
    }
  } else {
    // A repair's pull requests are verified merged like a ticket's; it may also end without one.
    if (job.kind === 'repair') await verifyMerged(project, report.prUrls);
    // A failure a repair leaves is recorded in the tracker, so a run that gave up never ends without a trace.
    if (job.kind === 'repair' && report.status === 'complete' && report.unrepairedJobs.length && !report.createdTaskIds.length) throw new Error('Repair left failed jobs unrepaired without a ticket; file one and list it in createdTaskIds');
    // An upstream review that created nothing reports no-work, so a truncated report cannot mark a release reviewed.
    if (job.kind === 'upstream' && report.status === 'complete' && !report.createdTaskIds.length) throw new Error('Upstream review reported complete without created tickets; report no-work if none were needed');
    for (const id of report.createdTaskIds) {
      const task = await tracker.task(id, project.trackerProjectId);
      if (task.projectId !== project.trackerProjectId) throw new Error(`${job.kind === 'upstream' ? 'Upstream review' : job.kind === 'repair' ? 'Repair' : 'Discovery'} report includes another project`);
      if (job.kind === 'upstream' && Date.parse(task.createdAt) < Date.parse(job.createdAt)) throw new Error('Upstream review report lists a ticket created before the review started');
    }
  }
}
// Dismissal keeps the workspace's branch, path and head so cleanup can still verify it.
export const UNCONFIRMED_LAUNCH = 'Dismissed because T3 could not confirm the launch';
const unconfirmedLaunchDismissed = (job: Pick<Job, 'state' | 'reason'>) =>
  job.state === 'dismissed' && job.reason === UNCONFIRMED_LAUNCH;
const lateLaunchHasWork = (thread: RuntimeRun, timeout: number) =>
  thread.phase(timeout) === 'executing' || thread.phase() === 'waiting-on-human' || thread.backgroundWork.length > 0;

async function dismissJob(store: Store, job: Job, reason: string, at?: { branch: string | null; worktreePath: string | null }) {
  job.state = 'dismissed'; job.reason = reason;
  job.dismissedBranch = at?.branch ?? undefined; job.dismissedWorktreePath = at?.worktreePath ?? undefined;
  if (at?.worktreePath && existsSync(at.worktreePath)) {
    try { job.dismissedHead = await git(at.worktreePath, ['rev-parse', 'HEAD']); } catch { /* Keep unknown artifacts protected. */ }
  }
  // Stamped with the save, after the await: history deltas select by change time, so a time taken before another job's later save would fall behind the page's cursor.
  job.dismissedAt = new Date().toISOString();
  store.save(job); log('job-dismissed', { jobId: job.id, threadId: job.threadId });
}

export async function reconcile(c: Config, store: Store, runtime: Runtime, tracker: Tracker, threads: readonly RuntimeRun[], allowMonitorStop = true, allowCleanup = true) {
  let listed: Promise<readonly RuntimeRun[]> | undefined;
  const byId = new Map(threads.map(t => [t.id, t]));
  await readAll(store.jobSummaries('unsettled').map(original => store.exclusive([`job:${original.id}`], async () => {
    await backgroundCheckpoint();
    const job = store.job(original.id, 'branch')!;
    delete job.reportMissing;
    const t = byId.get(job.threadId);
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
    if (t?.settlement === 'settled' && t.phase(c.monitoringTimeoutMinutes) !== 'executing') {
      try {
        if (t.phase() === 'waiting-on-human') throw new Error('T3 is awaiting human input');
        if (job.state !== 'complete' || existsSync(job.reportPath)) {
          const report = readCompletionReport(job);
          if (report.status === 'awaiting-human') throw new Error(report.reason);
          if (job.state !== 'complete') await verifyCompletionReport(c, tracker, job, t, report);
        }
      } catch (error) { waitForReport(job, t, store, error); store.save(job); return; }
      await dismissJob(store, job, 'Dismissed by settling the task in T3', t); return;
    }
    if (job.state === 'complete') { if (t && allowMonitorStop && job.workspaceCleanedAt) await settleFinished(runtime, job, t); return; }
    if (!t) {
      // A thread T3 has shown before and no longer lists, even among archived threads, was deleted: its run cannot resume.
      if (job.thread && !(await (listed ??= runtime.snapshot(true).then(s => s.runs))).some(x => x.id === job.threadId)) {
        await dismissJob(store, job, 'Dismissed because its T3 thread was deleted', job.thread); return;
      }
      const age = Date.now() - Date.parse(job.createdAt);
      if (!job.thread && job.state === 'dispatching' && job.reason === 'T3 accepted dispatch') return;
      if (allowMonitorStop && !job.thread && job.state === 'dispatching' && age >= c.launchWindowMinutes * 60_000) {
        const release = job.taskId ? store.tryLock(`ticket:${job.taskId}`) : undefined;
        if (job.taskId && !release) return;
        try {
          if (await runtime.runMissing(job.threadId) !== true) return;
          if (job.taskId) await returnTicketToReady(c, tracker, job, UNCONFIRMED_LAUNCH);
          await dismissJob(store, job, UNCONFIRMED_LAUNCH);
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
          writeFileSync(`${job.reportPath}.tmp`, JSON.stringify({ jobId: job.id, status: 'awaiting-human', reason: `Background monitor made no turn progress for ${c.monitoringTimeoutMinutes} minutes. Session stopped; inspect review results and resume this thread. Merge authorization and required human validation still apply.`, prUrls: job.prUrls, createdTaskIds: [] }) + '\n', { mode: 0o600 });
          renameSync(`${job.reportPath}.tmp`, job.reportPath);
        }
        log('stalled-monitor-stop-requested', { jobId: job.id, threadId: job.threadId });
      }
      store.save(job); return;
    }
    if (t.phase(c.monitoringTimeoutMinutes) === 'executing' || ['dispatching', 'running'].includes(job.state)) job.lastExecutionAt = t.updatedAt;
    job.thread = { title: t.title, status: t.status, branch: t.branch, worktreePath: t.worktreePath, updatedAt: t.updatedAt, pending: t.pendingInput?.kind ?? null, pendingId: t.pendingInput?.id, pendingAt: t.pendingInput?.createdAt, background: t.backgroundWork.map(b => b.kind) };
    // The session's linked pull requests, before any report names them, so a run waiting on CI shows its PR.
    const linked = t.pullRequests.filter(p => p.source !== 'stack-dismissed').map(p => p.url);
    if (linked.some(url => !job.prUrls.includes(url))) job.prUrls = [...new Set([...job.prUrls, ...linked])];
    if (t.phase() === 'waiting-on-human') { job.state = 'waiting'; job.reason = 'T3 is awaiting human input'; }
    else if (t.phase(c.monitoringTimeoutMinutes) === 'executing') {
      if (job.state === 'waiting') job.resumedAt = new Date().toISOString();
      job.state = 'running';
      job.reason = t.phase(c.monitoringTimeoutMinutes, false) !== 'executing' && t.pullRequests.some(p => p.watching) ? 'Waiting on pull request checks and review' : 'Claude is executing';
    }
    // An unfinished turn yielded to its commands; their notification resumes it. A current report is still verified below.
    else if (t.waitingForCommands(c.monitoringTimeoutMinutes) && !currentReport(job, t)) { job.state = 'running'; job.reason = 'Waiting for background commands'; }
    else {
      try {
        const report = readCompletionReport(job);
        job.prUrls = report.prUrls;
        if (report.status === 'awaiting-human') { job.state = 'waiting'; job.reason = report.reason; }
        else {
          await verifyCompletionReport(c, tracker, job, t, report);
          // Its merge starts a run of each watched workflow, so the next pass reads them.
          if (report.prUrls.length) store.set(`repairExpect:${job.projectId}`, new Date().toISOString());
          if (job.kind === 'repair') job.repair = { ...job.repair!, repaired: report.repairedJobs, unrepaired: report.unrepairedJobs };
          if (job.kind === 'upstream') { const reviewed = await reviewedCandidate(job, report); if (reviewed) store.set(`upstreamReviewed:${job.upstream!.repo}`, reviewed); }
          else if (job.kind === 'discovery' && !report.createdTaskIds.length) store.set(`discoveryAfter:${job.projectId}`, String(Date.now() + c.discovery.emptyCooldownHours * 3_600_000));
          job.state = 'complete'; job.reason = report.reason; job.completedAt = new Date().toISOString();
          log('job-complete', { jobId: job.id, ticket: job.ticketKey, prUrls: job.prUrls });
        }
      } catch (error) { waitForReport(job, t, store, error); }
    }
    store.save(job);
  })));
}

// A verified finished run leaves the owner's T3 list on its own once its workspace is cleaned up, whatever its kind and
// whether or not it merged a pull request; a workspace cleanup refused keeps it in view. T3's automatic settlement refuses
// if the thread changed since this snapshot or the owner set its state himself; the factory also leaves pinned threads and
// threads with automatic settlement turned off alone, as T3 does.
async function settleFinished(runtime: Runtime, job: Job, t: RuntimeRun) {
  if (!t.autoSettleAllowed || t.archivedAt || t.hasActiveRun || t.pendingInput || t.backgroundWork.length || t.phase() === 'executing' || t.phase() === 'waiting-on-human') return;
  try { await runtime.settleRun(t); }
  catch (error) { log('job-settle-failed', { jobId: job.id, threadId: t.id, reason: safeError(error) }); }
}

// One existing cleanup step per job per sweep. Re-read durable state after every queued command;
// intermediate steps resume on the next pass, even after a service restart. Factory jobs go first;
// then the catalog's merged unused worktrees, one removal per step.
export async function cleanupNextWorkspace(c: Config, store: Store, runtime: Runtime, tracker: Tracker, visited: Set<string>, boundary: Parameters<typeof reclaimUnusedWorkspace>[5] = {}): Promise<boolean> {
  const job = store.jobSummaries('unsettled').find(job => !visited.has(job.id) && cleanupPending(job));
  if (!job) return reclaimUnusedWorkspace(c, store, runtime, tracker, visited, boundary);
  visited.add(job.id);
  const path = job.workspaceCleanup?.path ?? job.thread?.worktreePath ?? job.dismissedWorktreePath;
  await store.exclusive([`job:${job.id}`, ...path ? [`path:${canonicalPath(path)}`] : []], async () => {
    const current = store.job(job.id);
    if (current && cleanupPending(current)) await cleanupCompletedWorkspace(c, store, runtime, tracker, current);
  });
  return true;
}

export async function verifyCleanupHead(c: Config, store: Store, tracker: Tracker, job: Job, threads: readonly RuntimeRun[], branch: string, path: string): Promise<string> {
  const project = projectFor(c, job);
  let head: string;
  if (job.kind === 'ticket' && job.prUrls.length) {
    const task = await tracker.task(job.taskId!, project.trackerProjectId);
    if (!ticketClosed(project, task, true)) throw new Error('Ticket is no longer Done');
    const history = await historicalArtifacts(project, [{ ...job, state: 'complete' }], threads, branch, store);
    if (!history.branches.has(branch)) throw new Error('Workspace head is not verified merged');
    head = history.branches.get(branch)!;
  } else {
    // Discovery and tickets closed without delivery verify their head against the release branch.
    head = job.workspaceCleanup?.head ?? await git(path, ['rev-parse', 'HEAD']);
    if (!await released(project, head)) {
      // The superseding merge may already be on the remote while the local tracking ref is still stale.
      if (!existsSync(job.reportPath) || !readCompletionReport(job).supersededBy) throw new Error('Workspace head is not part of the release branch');
      await verifyReleasedWorkspaceHead(project, head);
    }
  }
  return head;
}

export async function cleanupCompletedWorkspace(c: Config, store: Store, runtime: Runtime, tracker: Tracker, job: Job, boundary: { processes?: typeof processWorkspaces; actionId?: string } = {}) {
  let mutationUncertain = false;
  const mutate = async (work: () => Promise<unknown>) => { mutationUncertain = true; await work(); mutationUncertain = false; };
  const identity = (j: Job) => JSON.stringify([j.threadId, j.projectId, j.taskId, j.messageId, j.command, j.reportPath, j.state, j.createdAt]);
  job.workspaceCleanupAttemptedAt = new Date().toISOString(); store.save(job);
  // Ownership compares the launch command, which only a read by ID returns.
  const ownership = identity(store.job(job.id) ?? job);
  const maintenance = (patch: Record<string, unknown>) => store.set('cleanupMaintenance', JSON.stringify({ ...JSON.parse(store.get('cleanupMaintenance') ?? '{}'), lastAttempt: job.workspaceCleanupAttemptedAt, jobId: job.id, error: undefined, ...patch }));
  maintenance({ state: 'inspecting' });
  const checkOwner = () => {
    const current = store.job(job.id);
    if (!current || identity(current) !== ownership) throw new Error('Factory ownership changed before command stop');
  };
  try {
    if (store.cleanupActions().some(a => a.id !== boundary.actionId && [job.workspaceCleanup?.path, job.thread?.worktreePath, job.dismissedWorktreePath].some(p => p && cleanupActionPending(a, p)))) throw new Error('Operator cleanup outcome is uncertain; preserve workspace pending inspection');
    // A recorded workspace that is neither on disk nor registered leaves nothing to clean; verifying it every retry only churns.
    const recorded = [...new Set([job.workspaceCleanup?.path, job.thread?.worktreePath, job.dismissedWorktreePath].filter((p): p is string => !!p).map(canonicalPath))];
    const configured = c.projects.find(p => p.trackerProjectId === job.projectId);
    const registered = recorded.length && configured ? (await worktrees(configured.repoPath)).map(t => canonicalPath(t.path)) : [];
    if (recorded.length && recorded.every(p => !existsSync(p) && !registered.includes(p))) {
      store.record('cleanup.confirmed', 'Already-absent workspace finalized', { path: recorded[0], outcome: 'already-absent', physicalRemoval: false }, job.id);
      job.workspaceCleanedAt = new Date().toISOString(); job.workspaceCleanupError = job.workspaceCleanupBlockedAt = undefined; store.save(job);
      maintenance({ state: 'complete', lastSuccess: job.workspaceCleanedAt });
      return;
    }
    // A worktree of a project that is no longer configured cannot be verified; keep it quietly instead of alarming every retry.
    if (!configured) { job.workspaceCleanupError = 'Project is no longer configured; worktree kept'; job.workspaceCleanupBlockedAt = new Date().toISOString(); store.save(job); return; }
    const project = projectFor(c, job), fresh = await runtime.snapshot(true), thread = fresh.runs.find(t => t.id === job.threadId);
    if (!thread) throw new Error('Completion thread is unavailable; use explicit deletion review');
    if (thread.projectId !== project.runtimeProjectId) throw new Error('Thread no longer belongs to its Factory project');
    const commands = thread.backgroundWork.some(t => t.kind === 'command');
    let reportText: string | undefined, reportWrittenAt = Infinity;
    if (commands || job.commandStop || !job.completedAt) {
      reportText = readFileSync(job.reportPath, 'utf8');
      reportWrittenAt = statSync(job.reportPath).mtimeMs;
      const report = readCompletionReport(job);
      if (report.status === 'awaiting-human') throw new Error('Completion is awaiting human input');
      await verifyCompletionReport(c, tracker, job, thread, report);
      if (job.kind === 'ticket') {
        const task = await tracker.task(job.taskId!, project.trackerProjectId);
        if (!ticketClosed(project, task, report.prUrls.length > 0)) throw new Error('Ticket is no longer Done');
      }
      checkOwner();
      job.prUrls = report.prUrls;
      job.completedAt ??= job.dismissedAt ?? new Date().toISOString();
      store.save(job);
    }
    const snapshotAt = thread.updatedAt;
    const completedAt = Date.parse(job.completedAt!);
    const userCompletedAt = Math.min(completedAt, reportWrittenAt);
    const busy = (t: RuntimeRun) => t.phase(c.monitoringTimeoutMinutes, false) === 'executing' || t.phase() === 'waiting-on-human' || !!t.orphaned || t.backgroundWork.some(task => task.kind !== 'monitor' && !(t.id === job.threadId && task.kind === 'command'));
    const resumed = (t: RuntimeRun) => Date.parse(t.latestUserMessageAt ?? job.createdAt) > userCompletedAt || Date.parse(t.latestRunCompletedAt ?? job.createdAt) > completedAt;
    // T3 could still recover an orphaned run, so its workspace stays until T3 ends the run.
    if (thread.orphaned) throw new Error('Thread has an orphaned T3 run; settle it in T3 before workspace cleanup');
    if (busy(thread)) throw new Error('Workspace still has active or pending work');
    if (resumed(thread)) throw new Error('Completed thread has resumed since completion');
    const pending = job.workspaceCleanup, workspace = pending?.path ?? thread.worktreePath;
    if (!workspace && commands) throw new Error('Command workspace ownership cannot be verified');
    if (!workspace) { job.workspaceCleanedAt = new Date().toISOString(); store.save(job); return; }
    const path = canonicalPath(workspace);
    // The job's own record of this path is the evidence that lets a leftover directory count as removable.
    const physical = await inspectWorkspace(project.repoPath, path, false, undefined, true);
    if ((physical.present || physical.registered) && !physical.removable) throw new Error('Preserve unregistered, locked or primary workspace');
    if (physical.tracked || physical.untracked) throw new Error(`Preserve workspace changes: ${physical.tracked} tracked, ${physical.untracked} untracked`);
    const assigned = assignedBranch(job);
    if (!assigned) throw new Error('Workspace was not assigned by a Factory launch');
    const checkout = physical.present && !physical.leftover;
    const checkoutBranch = checkout ? await git(path, ['rev-parse', '--abbrev-ref', 'HEAD']) : null;
    const branch = pending?.branch ?? (checkoutBranch && checkoutBranch !== 'HEAD' ? checkoutBranch : thread.branch ?? assigned);
    if (thread.worktreePath && canonicalPath(thread.worktreePath) !== path) throw new Error('Thread workspace changed during cleanup');
    if (path === canonicalPath(project.repoPath)) throw new Error('Preserve the primary checkout');
    const bound = (t: RuntimeRun) => t.worktreePath != null && (canonicalPath(t.worktreePath) === path || canonicalPath(t.worktreePath).startsWith(path + sep));
    // T3 binds subagents to their parent's worktree. They belong to the job, but only once idle.
    const shared = (threads: readonly RuntimeRun[], subagents: RuntimeRun[]) => threads.some(t => t.id !== thread.id && !subagents.some(s => s.id === t.id) && bound(t));
    const subagents = subagentDescendants(fresh.runs, thread.id);
    if (shared(fresh.runs, subagents)) throw new Error('Workspace is shared with another thread');
    if (subagents.some(t => busy(t) || resumed(t))) throw new Error('Workspace is shared with an active subagent');
    const head = await verifyCleanupHead(c, store, tracker, job, fresh.runs, branch, path);
    if (pending && pending.head !== head) throw new Error('Verified workspace head changed');
    if (checkout) {
      if ((await dirtyEntries(path)).length || await git(path, ['rev-parse', 'HEAD']) !== head || (checkoutBranch !== branch && checkoutBranch !== 'HEAD')) throw new Error('Preserve dirty or changed workspace');
    }
    if (commands) {
      if (job.commandStop && job.commandStop.status !== 'confirmed') throw new Error(`Command stop ${job.commandStop.status}; awaiting T3 confirmation`);
      await runtime.stopCommands(thread, completedAt, userCompletedAt, async () => {
        await verifyCompletionReport(c, tracker, job, thread, readCompletionReport(job));
        if (readFileSync(job.reportPath, 'utf8') !== reportText || (await dirtyEntries(path)).length || await git(path, ['rev-parse', 'HEAD']) !== head || await git(path, ['rev-parse', '--abbrev-ref', 'HEAD']) !== checkoutBranch) throw new Error('Completion report or workspace changed before command stop');
        const latest = await runtime.snapshot(true), confirmed = latest.runs.find(t => t.id === thread.id), children = subagentDescendants(latest.runs, thread.id);
        checkOwner();
        if (!confirmed || confirmed.updatedAt !== snapshotAt || confirmed.projectId !== thread.projectId || confirmed.worktreePath !== thread.worktreePath || confirmed.branch !== thread.branch || busy(confirmed) || resumed(confirmed) || confirmed.hasActiveRun || confirmed.pendingInput || confirmed.backgroundWork.some(t => t.kind !== 'command') || shared(latest.runs, children) || children.some(t => busy(t) || resumed(t) || t.backgroundWork.length)) throw new Error('Thread or workspace changed before command stop');
        job.commandStop = { status: 'requested', requestedAt: new Date().toISOString() };
        job.workspaceCleanupError = job.workspaceCleanupBlockedAt = undefined; store.save(job);
        log('job-command-stop-requested', { jobId: job.id, threadId: thread.id });
      });
      const confirmation = (await runtime.snapshot(true)).runs.find(t => t.id === thread.id);
      checkOwner();
      if (!confirmation || confirmation.backgroundWork.length || busy(confirmation) || resumed(confirmation)) throw new Error('Command stop requested; awaiting T3 confirmation');
      // Even immediate confirmation advances removal only on a subsequent maintenance pass.
      job.commandStop!.status = 'confirmed'; job.commandStop!.confirmedAt = new Date().toISOString(); store.save(job);
      return;
    }
    if (job.commandStop && job.commandStop.status !== 'confirmed') {
      job.commandStop.status = 'confirmed'; job.commandStop.confirmedAt = new Date().toISOString();
      job.workspaceCleanupError = job.workspaceCleanupBlockedAt = undefined; store.save(job);
      log('job-command-stop-confirmed', { jobId: job.id, threadId: thread.id });
    }
    const monitored = [thread, ...subagents].filter(t => t.backgroundWork.length);
    if (monitored.length) {
      for (const t of monitored) await mutate(() => runtime.stop(t.id));
      return;
    }
    const boundSubagents = subagents.filter(bound);
    if (boundSubagents.length) {
      for (const t of boundSubagents) await mutate(() => runtime.detachWorkspace(t));
      return; // Detach owned subagents before the job thread, one step per cycle.
    }
    if (thread.worktreePath) {
      job.workspaceCleanup = { path, branch, head }; job.workspaceCleanupError = job.workspaceCleanupBlockedAt = undefined; store.save(job);
      await mutate(() => runtime.detachWorkspace(thread));
      return; // Let T3 detach the idle provider session before removing its directory.
    }
    // T3 can leave this thread's idle setup shell open in the workspace. Close only its idle terminals; the process check stays authoritative.
    const terminals = (await runtime.terminals()).filter(t => t.threadId === thread.id && (t.status === 'starting' || t.status === 'running'));
    if (terminals.some(t => t.status === 'starting' || t.hasRunningSubprocess)) throw new Error('A T3 terminal for this thread is still running a command');
    if (terminals.length) {
      for (const t of terminals) await mutate(() => runtime.closeTerminal(thread.id, t.terminalId));
      return; // Let the shells exit before checking running processes.
    }
    const removal = await removeWorkspace(project.repoPath, path, false, async () => {
      if (!boundary.processes) await reapOrphans(path);
      const cwds = await (boundary.processes ?? processWorkspaces)();
      if (cwds.some(cwd => cwd === path || cwd.startsWith(path + sep))) throw new Error('A running process is still using the workspace');
      const latest = await runtime.snapshot(true), confirmed = latest.runs.find(t => t.id === thread.id), latestSubagents = subagentDescendants(latest.runs, thread.id);
      if (!confirmed || confirmed.updatedAt !== snapshotAt || confirmed.worktreePath !== null || confirmed.phase(c.monitoringTimeoutMinutes) === 'executing' || confirmed.phase() === 'waiting-on-human' || confirmed.backgroundWork.length || shared(latest.runs, latestSubagents) || latestSubagents.some(t => bound(t) || busy(t) || resumed(t) || t.backgroundWork.length)) throw new Error('Thread or workspace changed before removal');
      await runtime.verifyIdle(confirmed, job.commandStop?.status === 'confirmed');
      for (const child of latestSubagents) await runtime.verifyIdle(child);
      if (checkout && (await git(path, ['rev-parse', 'HEAD']) !== head || (await dirtyEntries(path)).length || await git(path, ['rev-parse', '--abbrev-ref', 'HEAD']) !== checkoutBranch)) throw new Error('Workspace changed before removal');
      checkOwner();
    }, () => { mutationUncertain = true; }, true);
    mutationUncertain = false;
    store.record('cleanup.confirmed', removal.outcome === 'removed' ? 'Worktree physically removed' : 'Already-absent workspace finalized', { path, ...removal }, job.id);
    job.workspaceCleanedAt = new Date().toISOString(); job.workspaceCleanupError = job.workspaceCleanupBlockedAt = undefined; store.save(job);
    maintenance({ state: 'complete', lastSuccess: job.workspaceCleanedAt });
    log('job-workspace-cleaned', { jobId: job.id, threadId: job.threadId, path });
  } catch (error) {
    const reason = safeError(error);
    maintenance({ state: 'blocked', error: reason });
    const current = store.job(job.id);
    if (!current) { log('job-workspace-cleanup-blocked', { jobId: job.id, reason }); return; }
    if (identity(current) !== ownership) {
      current.workspaceCleanupError = reason; current.workspaceCleanupBlockedAt = new Date().toISOString(); store.save(current); return;
    }
    if (job.commandStop?.status === 'requested' && !reason.startsWith('Command stop requested;')) {
      job.commandStop.status = 'uncertain'; job.commandStop.error = reason;
    }
    if (job.workspaceCleanupError !== reason) log('job-workspace-cleanup-blocked', { jobId: job.id, reason });
    job.workspaceCleanupError = reason; job.workspaceCleanupBlockedAt = new Date().toISOString(); store.save(job);
    return { uncertain: mutationUncertain };
  } finally {
    if (JSON.parse(store.get('cleanupMaintenance') ?? '{}').state === 'inspecting') maintenance({ state: 'pending' });
  }
}

// The owner used this provider too recently for ticket and discovery work; reviews ignore it.
const idleBlocked = (c: Config, activity: { active: boolean; idleMinutes: number }) => activity.active || activity.idleMinutes < c.idleMinutes;
const activityClock = (driver: string) => driver === 'claudeAgent' ? 'lastPersonalActivity.v3' : `lastPersonalActivity.${driver}.v3`;
/** The earliest future moment the clock alone can change a quiet decision: a reported quota window resets, a provider's idle window ends or a discovery cooldown ends. */
export function nextDeadline(c: Config, store: Store, decision: Outcome & { quota?: { windows?: { resetsAt?: string }[] } }, now = Date.now()): number {
  const resets = (d: typeof decision): (string | undefined)[] => [d.quota, ...((d.streams ?? []) as typeof decision[]).map(s => s.quota)].flatMap(q => q?.windows?.map(w => w.resetsAt) ?? [])
    .concat(((d.dispatches ?? []) as typeof decision[]).flatMap(resets));
  const idle = SUPPORTED_DRIVERS.map(driver => Date.parse(store.get(activityClock(driver)) ?? '') + c.idleMinutes * 60_000);
  const cooldowns = c.projects.map(project => Number(store.get(`discoveryAfter:${project.trackerProjectId}`) ?? 0));
  return Math.min(...[...resets(decision).map(at => Date.parse(at ?? '')), ...idle, ...cooldowns].filter(at => at > now));
}
export async function personalActivity(runtime: Runtime, threads: readonly RuntimeRun[], jobs: Job[], store: Store, monitoringTimeoutMinutes = DEFAULT_MONITORING_TIMEOUT_MINUTES, driver = 'claudeAgent', instances = new Map<string, string>(), persist = true) {
  // Old polling-based timestamps can be inflated by passive commands and stale child markers. Rebuild once
  // from T3's actual events, then retain this corrected clock across archiving/restarts.
  const clockKey = activityClock(driver);
  const autonomousRoots = runtime.autonomousRunIds ?? [];
  const scopeKey = `personalActivityScope.${driver}`, scope = JSON.stringify([...new Set(autonomousRoots)].sort());
  const rebuild = store.get(scopeKey) !== scope;
  let last = (!rebuild && store.get(clockKey)) || '1970-01-01T00:00:00.000Z';
  const owned = new Map(jobs.map(j => [j.threadId, j]));
  const threadsById = new Map(threads.map(t => [t.id, t]));
  const autonomous = new Set(autonomousRoots);
  const children = new Map<string, string[]>();
  for (const t of threads) {
    const parent = t.subagentOf;
    if (!parent) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(t.id);
  }
  for (const id of autonomous) {
    for (const child of children.get(id) ?? []) autonomous.add(child);
    for (const task of threadsById.get(id)?.backgroundWork ?? []) {
      if (typeof task.childRunId === 'string') autonomous.add(task.childRunId);
    }
  }
  let active = false;
  for (const t of threads) {
    if (autonomous.has(t.id)) continue;
    if ((instances.get(t.providerInstanceId) ?? t.providerInstanceId) !== driver && t.modelProviderId !== driver) continue;
    const job = owned.get(t.id);
    if (job?.state === 'dismissed' && t.settlement === 'settled' && t.phase(monitoringTimeoutMinutes) !== 'executing') continue;
    if ((!job || ['complete', 'dismissed'].includes(job.state)) && t.providerExecuting(monitoringTimeoutMinutes)) {
      active = true; last = new Date().toISOString();
    }
    if (job) {
      // T3 responses resume directly. Count replies even in already-completed factory threads.
      if (store.get(`seenOwned:${t.id}`) !== t.updatedAt) {
        const detail = await backgroundRead(() => runtime.detail(t.id));
        const personal = detail.messages.filter(m => m.role === 'user' && m.id !== job.messageId && !job.automationMessageIds?.includes(m.id));
        const latest = [...personal.map(m => m.createdAt), ...detail.responses.map(a => a.createdAt)].sort().at(-1);
        if (latest && latest > (job.lastPersonalActivity ?? '')) {
          job.lastPersonalActivity = latest;
          if (persist) store.save({ ...store.job(job.id)!, lastPersonalActivity: latest });
        }
        if (persist) store.set(`seenOwned:${t.id}`, t.updatedAt);
      }
      if (job.lastPersonalActivity && job.lastPersonalActivity > last) last = job.lastPersonalActivity;
      if (['complete', 'dismissed'].includes(job.state) && job.lastPersonalActivity && t.latestRunCompletedAt && t.latestRunCompletedAt > last) last = t.latestRunCompletedAt;
      continue;
    }
    // A personal CI/test watcher consumes no Claude turn and must not renew idle time.
    if (t.latestRunCompletedAt && t.latestRunCompletedAt > last) last = t.latestRunCompletedAt;
    if (t.latestUserMessageAt && t.latestUserMessageAt > last) last = t.latestUserMessageAt;
    // An approval response can resume a turn without updating latestUserMessageAt.
    const seenKey = `seenPersonal.v3:${t.id}`;
    const seen = rebuild ? undefined : store.get(seenKey);
    if (t.updatedAt !== seen && Date.parse(t.updatedAt) > Date.now() - 86_400_000) {
      const detail = await backgroundRead(() => runtime.detail(t.id));
      for (const a of detail.responses) if (a.createdAt > last) last = a.createdAt;
      if (persist) store.set(seenKey, t.updatedAt);
    }
  }
  if (persist) {
    store.set('lastPersonalActivity', last);
    store.set(clockKey, last);
    store.set(scopeKey, scope);
  }
  return { active, last, idleMinutes: Math.max(0, (Date.now() - Date.parse(last)) / 60_000) };
}

// personalActivity's per-thread markers outlive threads deleted in T3. Once a day, drop those of threads T3 no longer
// lists, active or archived. A thread that returns costs one more detail read, like a new one. A failed read retries next wake.
export async function pruneActivityMarkers(runtime: Runtime, store: Store) {
  if (Date.now() - (Date.parse(store.get('activityMarkersPrunedAt') ?? '') || 0) < 86_400_000) return;
  const listed = (await backgroundRead(() => runtime.inventorySnapshot())).runs.map(thread => thread.id);
  for (const prefix of ['seenOwned:', 'seenPersonal.v3:']) store.deleteUnlisted(prefix, listed);
  store.set('activityMarkersPrunedAt', new Date().toISOString());
}

const mergedSchema = z.object({ state: z.string(), headRefName: z.string(), headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/) });
// A merged pull request is immutable, so its head is remembered and never read from GitHub twice.
async function mergedPullRequest(project: Project, url: string, store?: Store, persist = true) {
  const key = `prMerged:${url}`, known = store?.get(key);
  if (known) return mergedSchema.parse(JSON.parse(known));
  const pr = mergedSchema.parse(await gh(['pr', 'view', url, '--repo', project.githubRepo, '--json', 'state,headRefName,headRefOid']));
  if (persist && pr.state === 'MERGED') store?.set(key, JSON.stringify(pr));
  return pr;
}
async function historicalArtifacts(project: Project, history: Job[], threads: readonly RuntimeRun[], expectedBranch?: string, store?: Store, persist = true) {
  const branches = new Map<string, string>(), inactiveThreads = new Set<string>();
  for (const job of history) {
    const thread = threads.find(t => t.id === job.threadId);
    const branch = expectedBranch ?? job.workspaceCleanup?.branch ?? job.dismissedBranch ?? assignedBranch(job) ?? thread?.branch;
    if (!branch) continue;
    if (job.state === 'dismissed') {
      if (!job.dismissedAt) continue;
      // Settled after cleanup unbound the thread: the head cleanup verified as released stands in for the one dismissal could not read.
      // T3 can also delete the thread with its worktree before dismissal reads it; the branch untouched at its released creation commit then speaks for itself.
      const dismissedHead = job.dismissedHead ?? job.workspaceCleanup?.head ?? await untouchedHead(project, branch, thread?.worktreePath ?? job.dismissedWorktreePath);
      if (!dismissedHead) continue;
      const cleanedBinding = (job.workspaceCleanedAt || job.workspaceCleanup) && thread?.branch === null && thread.worktreePath === null;
      if (thread && (thread.settlement !== 'settled' || thread.phase() === 'executing' || (thread.branch !== branch && !cleanedBinding) || Date.parse(thread.latestUserMessageAt ?? job.createdAt) > Date.parse(job.dismissedAt) || Date.parse(thread.latestRunCompletedAt ?? job.createdAt) > Date.parse(job.dismissedAt))) continue;
      const worktreePath = thread?.worktreePath ?? job.dismissedWorktreePath ?? job.workspaceCleanup?.path;
      if (worktreePath && existsSync(join(worktreePath, '.git'))) {
        const [head, changes] = await readAll([git(worktreePath, ['rev-parse', 'HEAD']), dirtyEntries(worktreePath)]);
        if (head !== dismissedHead || changes.length) continue;
      }
      branches.set(branch, dismissedHead); if (thread) inactiveThreads.add(thread.id); continue;
    }
    // The completed thread is inactive while idle, unresumed, and clean at its verified head.
    const release = async (head: string) => {
      if (!thread || thread.phase() === 'executing' || thread.phase() === 'waiting-on-human' || !(thread.branch === branch || (thread.branch === null && thread.worktreePath === null)) || !job.completedAt ||
          Date.parse(thread.latestUserMessageAt ?? job.createdAt) > Date.parse(job.completedAt) ||
          Date.parse(thread.latestRunCompletedAt ?? job.createdAt) > Date.parse(job.completedAt)) return;
      if (thread.worktreePath && existsSync(join(thread.worktreePath, '.git'))) {
        const [current, changes] = await readAll([git(thread.worktreePath, ['rev-parse', 'HEAD']), dirtyEntries(thread.worktreePath)]);
        if (current !== head || changes.length) return;
      }
      inactiveThreads.add(thread.id);
    };
    if (!job.prUrls.length) {
      // Closed without delivery: the branch must still be untouched at its released creation commit.
      const tip = await untouchedHead(project, branch, thread?.worktreePath);
      if (tip) { branches.set(branch, tip); await release(tip); }
      continue;
    }
    for (const url of job.prUrls) {
      if (pullRequestRef(url)?.repo !== project.githubRepo.toLowerCase()) continue;
      const pr = await mergedPullRequest(project, url, store, persist);
      if (pr.state !== 'MERGED') continue;
      // Agents may push the Factory branch under another name; the local branch tip then identifies the delivered PR.
      if (pr.headRefName !== branch && await branchTip(project, branch) !== pr.headRefOid) continue;
      branches.set(branch, pr.headRefOid); branches.set(pr.headRefName, pr.headRefOid);
      await release(pr.headRefOid);
      break;
    }
  }
  return { branches, inactiveThreads };
}

async function openPullRequests(project: Project, store?: Store, fresh = false) {
  const read = async () => {
    const client = store && githubClients.get(store);
    return pullRequestsSchema.parse(client ? await client.pullRequests(project.githubRepo) : await gh(['pr', 'list', '--repo', project.githubRepo, '--state', 'open', '--limit', '1000', '--json', 'title,headRefName,body']));
  };
  return store ? repositoryRead(store, `prs:${project.githubRepo}`, read, fresh) : read();
}
// Extend historical release checks to explicit settlements outside Factory, without releasing any Factory-owned work by this path.
async function ticketArtifacts(project: Project, key: string, taskId: string, threads: readonly RuntimeRun[], jobs: Job[], store: Store, prs: Promise<Awaited<ReturnType<typeof openPullRequests>>>, persist: boolean) {
  const openPR = (await prs).some(pr => mentionsTicket(`${pr.title}\n${pr.headRefName}\n${pr.body}`, key));
  const history = jobs.filter(j => j.taskId === taskId && ['complete', 'dismissed'].includes(j.state));
  const artifacts = await historicalArtifacts(project, history, threads, undefined, store, persist);
  for (const thread of threadsReferencingTicket(threads, project.runtimeProjectId, key)) {
    if (jobs.some(j => j.threadId === thread.id) || thread.settlement !== 'settled' || thread.phase() === 'executing' || thread.phase() === 'waiting-on-human' || thread.hasActiveRun || thread.pendingInput || thread.backgroundWork.length || !thread.branch || !thread.worktreePath || !existsSync(thread.worktreePath)) continue;
    // A shared checkout or branch can still belong to work whose title does not mention this ticket.
    if (threads.some(t => t.id !== thread.id && (t.worktreePath === thread.worktreePath || t.projectId === project.runtimeProjectId && t.branch === thread.branch))) continue;
    try {
      const head = await untouchedHead(project, thread.branch, thread.worktreePath);
      if (!head || await git(thread.worktreePath, ['status', '--porcelain']) || await git(thread.worktreePath, ['branch', '--show-current']) !== thread.branch) continue;
      artifacts.branches.set(thread.branch, head); artifacts.inactiveThreads.add(thread.id);
    } catch { /* Unverifiable discussions retain their duplicate protection. */ }
  }
  return { ...artifacts, openPR };
}

const READ_CONCURRENCY = 6;
const githubClients = new WeakMap<Store, Pick<GitHub, 'pullRequests'>>();
const repositoryReads = new WeakMap<Store, { context: ReadContext; entries: Map<string, { at?: number; settled: boolean; pending: Promise<unknown> }> }>();
function repositoryRead<T>(store: Store, key: string, read: () => Promise<T>, fresh = false): Promise<T> {
  let cache = repositoryReads.get(store);
  if (!cache) {
    cache = { context: new ReadContext(), entries: new Map() }; repositoryReads.set(store, cache);
    const owned = cache;
    store.onClose = () => { owned.context.controller.abort(new Error('Factory ledger closed')); owned.entries.clear(); };
  }
  let entry = cache.entries.get(key);
  if (!entry || (!readContext() && entry.settled) || (fresh ? entry.settled || entry.at !== undefined && entry.at < (readContext()?.startedAtMonotonic ?? performance.now()) : entry.settled && entry.at !== undefined && performance.now() - entry.at > 1000)) {
    let at: number | undefined;
    const pending = cache.context.run(async () => {
      // Let already-queued callers join before starting I/O or a blocking spawn.
      // Once capture starts, later fresh callers must obtain a new snapshot.
      await backgroundCheckpoint(); at = performance.now(); return read();
    });
    entry = { get at() { return at; }, settled: false, pending }; cache.entries.set(key, entry);
    const owned = entry, entries = cache.entries;
    void pending.then(() => { owned.settled = true; }, () => { if (entries.get(key) === owned) entries.delete(key); });
  }
  const pending = entry.pending as Promise<T>;
  return readPhase(key.startsWith('prs:') ? 'github.read' : 'git.read', signal => waitFor(pending, signal));
}
// Limit I/O, rather than recursive walks, so deep or shared ancestry cannot deadlock.
function readLimiter() {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(read: () => Promise<T>): Promise<T> => {
    if (active < READ_CONCURRENCY) active++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try { return await read(); }
    finally { const next = waiting.shift(); if (next) next(); else active--; }
  };
}

// Retain successful/shared reads, but let a cancelled or failed read be retried in a fresh context.
function cachedRead<T>(cache: Map<string, Promise<T>>, id: string, read: () => Promise<T>): Promise<T> {
  if (!cache.has(id)) cache.set(id, read().catch(error => { cache.delete(id); throw error; }));
  return cache.get(id)!;
}

const taskOwners = (jobs: Job[]) => new Map(jobs.filter(job => !['complete', 'dismissed'].includes(job.state)).map(job => [job.taskId, job]));
const ticketPreparations = new WeakMap<Store, Map<string, Candidate>>();
// A preparation holds its ticket's lock until it clears its entry. Reading it through isLocked records that admission saw
// the reservation, so its release invalidates a decision the reserved label slot held back.
function preparingLabels(store: Store) {
  return [...(ticketPreparations.get(store)?.values() ?? [])].filter(ticket => store.isLocked(`ticket:${ticket.id}`)).map(ticket => ({ state: 'dispatching' as const, threadId: '', projectId: ticket.projectId, labels: ticket.labels?.map(label => label.name) }));
}
// Refs that name the ticket, apart from released Factory branches at their verified heads.
function conflictingRefs(key: string, refs: string, released: Map<string, string>) {
  return refs.split('\n').map(line => line.split('\t')).filter(([ref, head]) => mentionsTicket(ref, key) &&
    ![...released].some(([branch, mergedHead]) => head === mergedHead && (ref === `refs/heads/${branch}` || ref.startsWith('refs/remotes/') && ref.endsWith(`/${branch}`)))).map(([ref]) => ref);
}
const branchConflict = (key: string, refs: string, released: Map<string, string>) => conflictingRefs(key, refs, released).length > 0;

// Unnamed scheduling never takes a ticket from a running Epic, so the model and overrides chosen for the Epic always apply.
const activeEpicPlans = (store: Store) => store.plans('active').filter(plan => plan.epic);
function runningPlanHold(store: Store) {
  const active = activeEpicPlans(store);
  const queued = new Set(store.plans('active').filter(plan => plan.queued).flatMap(plan => planTickets(plan).map(ticket => ticket.id)));
  const epics = new Set(active.map(plan => plan.epic!.id)), tickets = new Set(active.flatMap(plan => plan.tickets.map(ticket => ticket.id)));
  return (ticket: Pick<Ticket, 'id' | 'epicId'>) => queued.has(ticket.id) ? 'Waits for its queued run' : tickets.has(ticket.id) || ticket.epicId && epics.has(ticket.epicId) ? 'Runs with its Epic' : '';
}
// An archived Epic can never start, so its members are not held for it. An unreadable catalog holds every member.
const unstartedEpicHold = (epics: Epic[] | undefined) => (ticket: Pick<Ticket, 'epicId'>) =>
  ticket.epicId && !epics?.find(epic => epic.id === ticket.epicId)?.archived ? 'Waits for its Epic to start' : '';
// Why unnamed scheduling leaves a ticket to its Epic. `epics` is the catalog read when the setting is on.
function epicHold(c: Config, store: Store, epics?: Epic[]) {
  const running = runningPlanHold(store), unstarted = unstartedEpicHold(epics);
  return (ticket: Pick<Ticket, 'id' | 'epicId'>) => running(ticket) || (c.holdEpicTicketsUntilStarted ? unstarted(ticket) : '');
}

function ticketStateBlock(project: Project, task: Ticket, owned?: Pick<Job, 'state'>) {
  return !project.readyStatuses.includes(task.status) ? `Ticket is ${task.status}; it must be in ${project.readyStatuses.join(' or ')}`
    : owned ? `Ticket already has a ${owned.state} factory run` : taskHold(task);
}

export async function inventory(c: Config, tracker: Tracker, threads: readonly RuntimeRun[], jobs: Job[], store: Store, ticketKey?: string, { persist = true, ignoredDone }: { persist?: boolean; ignoredDone?: ReadonlySet<string> } = {}) {
  // A project's switch stops only work the factory picks itself; a named ticket comes from any configured project.
  const projects = ticketKey ? c.projects : c.projects.filter(p => p.enabled);
  const heldForEpic = ticketKey ? () => '' : epicHold(c, store, c.holdEpicTicketsUntilStarted ? await epicCatalog(tracker).catch(() => undefined) : undefined);
  const all = new Map<string, Ticket>();
  const listedProjects = ticketKey ? projects.filter(p => ticketKey.startsWith(`${p.key}-`)) : projects;
  // Only ready columns can yield work; a named ticket is read from every column so its real status can be reported.
  await readAll(listedProjects.map(async p => {
    try {
      const tasks = ticketKey ? [await tracker.findTask(ticketKey, p.trackerProjectId)] : await listTickets(tracker, p.trackerProjectId, p.readyStatuses);
      for (const task of tasks) all.set(task.id, task);
    } catch (error) { if (!(ticketKey && error instanceof TicketNotFound)) throw error; }
  }));
  const owned = taskOwners(jobs);
  const ready: Candidate[] = [], skipped: Skipped[] = [];
  const potential = [...all.values()].filter(t => {
    const p = projects.find(p => p.trackerProjectId === t.projectId)!;
    const key = `${p.key}-${t.number}`;
    if (ticketKey && key !== ticketKey) return false;
    const reason = ticketStateBlock(p, t, owned.get(t.id));
    if (reason && ticketKey) skipped.push({ key, reason, id: t.id });
    return !reason;
  });
  if (ticketKey && ![...all.values()].some(t => `${projects.find(p => p.trackerProjectId === t.projectId)!.key}-${t.number}` === ticketKey)) skipped.push({ key: ticketKey, reason: 'Ticket was not found in its project' });
  // Caches hold promises so concurrent lookups of one task share a single read. Cancelled blockers always count as finished.
  const finalStatuses = new Map<string, Promise<string[]>>(c.projects.map(p => [p.trackerProjectId, Promise.resolve([...p.doneStatuses, 'cancelled'])]));
  const fetched = new Map<string, Promise<Ticket>>();
  const getTask = (id: string): Promise<Ticket> => {
    const known = all.get(id);
    if (known) return Promise.resolve(known);
    return cachedRead(fetched, id, () => tracker.task(id, undefined, true).then(task => { all.set(id, task); return task; }));
  };
  const isDone = async (id: string) => {
    if (ignoredDone?.has(id)) return true;
    const task = await getTask(id);
    const statuses = await cachedRead(finalStatuses, task.projectId, () => tracker.columns(task.projectId).then(r => z.array(z.object({ slug: z.string(), isFinal: z.boolean() }).passthrough()).parse(r).filter(c => c.isFinal).map(c => c.slug)));
    return statuses.includes(task.status);
  };
  const relationCache = new Map<string, Promise<z.infer<typeof relationsSchema>>>();
  const nativeLeaf = (task: Ticket) => task.version !== undefined && task.readiness?.ready === true;
  const relationsFor = (id: string) => cachedRead(relationCache, id, async () => {
    const task = await getTask(id);
    return relationsSchema.parse(await tracker.relations(id, false, !nativeLeaf(task), task));
  });
  // Read only after local and dependency checks pass. Keep captures across all batches in this inventory.
  const refs = new Map<string, Promise<string>>(), prs = new Map<string, ReturnType<typeof openPullRequests>>();
  const limit = readLimiter();
  const { blockersOf, openChildren } = dependencyRules(relationsFor, isDone, limit);
  const priorityFor = (task: Ticket, project: Project): TicketPriority => ({ priority: task.priority, labelRank: ticketLabelRank(task.labels ?? [], project.priorityLabels) });
  const inheritedPriority = async (task: Ticket, project: Project): Promise<TicketPriority> => {
    let priority = priorityFor(task, project);
    const pending = [task.id], visited = new Set<string>();
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      for (const relation of await limit(() => relationsFor(id))) {
        if (relation.relationType !== 'blocks' || relation.sourceTaskId !== id) continue;
        const dependent = await limit(() => getTask(relation.targetTaskId)).catch(() => undefined);
        const owner = dependent && projects.find(p => p.trackerProjectId === dependent.projectId);
        if (!dependent || !owner || owner.doneStatuses.includes(dependent.status) || dependent.status === 'cancelled') continue;
        const downstream = priorityFor(dependent, owner);
        if (compareTicketPriority(downstream, priority) < 0) priority = downstream;
        pending.push(dependent.id);
      }
    }
    return priority;
  };
  // Tickets are examined concurrently (bounded) and recorded in their original order.
  type Verdict = Skipped | { candidate: Candidate };
  const examine = async (t: Ticket): Promise<Verdict> => {
    const p = projects.find(p => p.trackerProjectId === t.projectId)!;
    const key = `${p.key}-${t.number}`;
    const hold = taskHold(t);
    if (hold) return { key, id: t.id, reason: hold };
    const leftToEpic = heldForEpic(t);
    if (leftToEpic) return { key, id: t.id, reason: leftToEpic };
    let difficulty: Candidate['difficulty'];
    try { difficulty = taskDifficulty(t); }
    catch { return { key, id: t.id, reason: 'Conflicting difficulty labels' }; }
    if (!difficulty) return { key, id: t.id, reason: 'Ticket needs a native difficulty before dispatch' };
    let reason = '';
    const blockers = await blockersOf(t.id), blockedBy: string[] = blockers === 'cycle' ? [] : blockers;
    if (blockers === 'cycle' || blockers.length) reason = 'Ticket or ancestor has an unfinished blocker or relation cycle';
    const children = nativeLeaf(t) ? [] : await openChildren(t.id);
    if (children.length) { reason = 'Umbrella has unfinished children; select leaves instead'; blockedBy.push(...children); }
    const candidate = async (): Promise<Candidate> => ({ id: t.id, projectId: t.projectId, key, title: t.title, createdAt: t.createdAt, difficulty, automationReady: t.automationReady, labels: t.labels ?? [], ...await inheritedPriority(t, p) });
    // A blocked ticket keeps what the queue needs to place it behind its blockers.
    if (reason && blockedBy.length) return { key, id: t.id, reason, blockedBy, ticket: await candidate() };
    if (reason) return { key, id: t.id, reason };
    // Earlier work holds the rest back. The code and evidence let the owner start a reconcile run from the row.
    const [branches, pulls] = await readAll([
      cachedRead(refs, p.repoPath, () => repositoryRead(store, `refs:${p.repoPath}`, () => git(p.repoPath, ['for-each-ref', '--format=%(refname)\t%(objectname)', 'refs/heads', 'refs/remotes']))),
      cachedRead(prs, p.githubRepo, () => openPullRequests(p, store)),
    ]);
    let artifacts = { branches: new Map<string, string>(), inactiveThreads: new Set<string>(), openPR: false };
    try { artifacts = await ticketArtifacts(p, key, t.id, threads, jobs, store, Promise.resolve(pulls), persist); }
    catch { reason = 'Previous work could not be verified; inspect its PR and worktree before restarting'; }
    const live = threadsReferencingTicket(threads, p.runtimeProjectId, key).filter(thread => !artifacts.inactiveThreads.has(thread.id)).map(thread => thread.id);
    const named = conflictingRefs(key, branches, artifacts.branches);
    if (!reason && live.length) reason = 'Existing T3 thread or branch references this ticket';
    if (!reason) {
      if (named.length) reason = 'Existing Git branch references this ticket';
      if (artifacts.openPR) reason = 'Existing open PR references this ticket';
    }
    if (reason) return { key, id: t.id, reason, conflict: 'artifacts', evidence: { threads: live, refs: named, openPR: artifacts.openPR } };
    return { candidate: await candidate() };
  };
  const verdicts: Verdict[] = new Array(potential.length);
  for (let start = 0; start < potential.length; start += READ_CONCURRENCY) {
    await backgroundCheckpoint();
    const batch = await backgroundRead(() => readAll(potential.slice(start, start + READ_CONCURRENCY).map(examine)));
    batch.forEach((verdict, i) => { verdicts[start + i] = verdict; });
  }
  for (const v of verdicts) {
    if ('candidate' in v) ready.push(v.candidate);
    else {
      const task = all.get(v.id!)!;
      let difficulty: Candidate['difficulty'];
      try { difficulty = taskDifficulty(task); } catch { /* Keep the classification refusal. */ }
      skipped.push({ ...v, ticket: { id: task.id, key: v.key, projectId: task.projectId, title: task.title, createdAt: task.createdAt, priority: task.priority, difficulty, automationReady: task.automationReady, ...v.ticket, labels: task.labels ?? [] } });
    }
  }
  return { ready, skipped, selected: selectTicket(ready, store.get('lastProject'), projects.map(p => p.trackerProjectId)) };
}

// Queue display is independent of provider admission and completion verification.
export async function refreshInventory(c: Config, store: Store, runtime: Runtime, tracker: Tracker) {
  await publishQueue(c, store, tracker, await inventory(c, tracker, (await runtime.snapshot()).runs, store.jobs(), store));
}
async function publishQueue(c: Config, store: Store, tracker: Tracker, queue: Pick<Queue, 'ready' | 'skipped'>) {
  store.set('upNext', JSON.stringify(upNext(c, store, queue)));
  await refreshEpics(c, store, tracker);
}

export interface Skipped extends TicketLaunchBlock { key: string; id?: string; blockedBy?: string[]; ticket?: Candidate }
export interface CycleOptions { requestId?: string; dryRun?: boolean; doctor?: boolean; manual?: boolean; overrideLimits?: OverrideLimits; ticket?: string; upstream?: string; epic?: string; reconcile?: string; model?: string; provider?: DispatchProvider; chain?: 'first' | 'all'; continuation?: boolean; agent?: boolean }
// The thresholds this start skips; automatic work skips none.
export const skips = (options: Pick<CycleOptions, 'manual' | 'overrideLimits'>) => new Set<OverridableLimit>(!options.manual ? [] : options.overrideLimits === true ? overridableLimits : options.overrideLimits || []);
// The dependency rules every start obeys: unfinished blockers (a parent's count for its subtasks) and an umbrella's open children.
function dependencyRules(rels: (id: string) => Promise<z.infer<typeof relationsSchema>>, done: (id: string) => Promise<boolean>, limit = readLimiter()) {
  const relations = new Map<string, Promise<z.infer<typeof relationsSchema>>>(), finished = new Map<string, Promise<boolean>>();
  const relationsFor = (id: string) => cachedRead(relations, id, () => limit(() => rels(id)));
  const isDone = (id: string) => cachedRead(finished, id, () => limit(() => done(id)));
  const blockersOf = async (id: string, ancestors = new Set<string>()): Promise<string[] | 'cycle'> => {
    if (ancestors.has(id)) return 'cycle';
    const visited = new Set([...ancestors, id]);
    const found = await readAll((await relationsFor(id)).map(async r => {
      if (r.relationType === 'blocks' && r.targetTaskId === id && !await isDone(r.sourceTaskId)) return [r.sourceTaskId];
      if (r.relationType === 'subtask' && r.targetTaskId === id) return blockersOf(r.sourceTaskId, visited);
      return [];
    }));
    if (found.some(value => value === 'cycle')) return 'cycle';
    return [...new Set(found.flatMap(value => value === 'cycle' ? [] : value))];
  };
  const openChildren = async (id: string) => {
    const children = await readAll((await relationsFor(id)).filter(r => r.relationType === 'subtask' && r.sourceTaskId === id).map(async r => await isDone(r.targetTaskId) ? [] : [r.targetTaskId]));
    return [...new Set(children.flat())];
  };
  return { blockersOf, openChildren };
}
// A long-lived caller (the service) keeps one T3 client and one connected tracker client across passes;
// a one-shot caller leaves these out and the pass opens and closes its own.
export interface Clients { runtime?: Runtime; tracker?: Tracker; github?: Pick<GitHub, 'pullRequests'>; deferCleanup?: boolean; deferReconcile?: boolean; backgroundInventory?: boolean; workKind?: 'tickets' | 'upstream' | 'chains'; providerDriver?: string; currentConfig?: () => Config; decide?: ReturnType<Store['decisionRecorder']> }
export type { Decision } from './store.ts';
type Queue = Awaited<ReturnType<typeof inventory>>;

const finished = (job: Pick<Job, 'state'>) => ['complete', 'dismissed'].includes(job.state);
// Running jobs retain reservations while commands can wake them without another admission check.
const holdsSlot = (job: Pick<Job, 'state'>, thread: RuntimeRun | undefined, timeout: number) =>
  !finished(job) && (['running', 'dispatching'].includes(job.state) || !!(thread && thread.phase(timeout) === 'executing'));
// The first thread listed under an ID wins, as a linear search would find it.
function threadsById(threads: readonly RuntimeRun[]) {
  const byId = new Map<string, RuntimeRun>();
  for (const thread of threads) if (!byId.has(thread.id)) byId.set(thread.id, thread);
  return byId;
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

// Temporary policy holds retain manual intent; invalid requests and uncertain launches never retry.
const limitHold = (reason: string) => ['label-limit', 'provider-disabled', 'provider-running', 'quota-reserve', 'quota-budget', 'waiting-for-idle', 'personal-provider-running', 'personal-provider-recently-active', 'gate-changed-before-dispatch', 'job-resumed-before-dispatch'].includes(reason);
const queuedPlan = (store: Store, key: string) => store.plans('active').find(plan => plan.queued && plan.target?.key === key);

const returnDecision = (result: Decision) => result;
export function dispatchPreview(result: Decision, ticket?: string): Decision {
  const { planId: _planId, ...details } = result;
  const key = typeof result.ticket === 'string' ? result.ticket : ticket?.trim().toUpperCase();
  const wouldStart = result.wouldStart ?? (key && result.reason === 'would-dispatch' ? [key] : []);
  const wouldWait = result.wouldWait ?? (key && result.reason !== 'would-dispatch' ? [key] : []);
  return { ...details, dryRun: true, wouldStart, wouldWait };
}

export async function cycle(c: Config, store: Store, options: CycleOptions = {}, clients: Clients = {}): Promise<Decision> {
  if (options.provider && (!options.manual || options.model && options.model !== 'auto')) throw new Error('A provider choice requires manual automatic model selection');
  if (options.upstream && (!options.manual || !githubRepoPattern.test(options.upstream) || options.ticket || options.chain)) throw new Error('An upstream review requires a specific manual repository and no ticket options');
  if (options.epic && (!options.manual || options.ticket || options.chain || options.upstream)) throw new Error('An Epic start requires a manual request and no ticket, chain or upstream options');
  const preview = options.manual && options.dryRun;
  clients = { ...clients, decide: preview ? returnDecision : clients.decide ?? store.decisionRecorder({ workKind: clients.workKind ?? 'tickets', providerDriver: clients.providerDriver, manual: options.manual }) };
  if (options.reconcile && (!options.manual || options.ticket || options.chain || options.upstream || options.epic)) throw new Error('A reconcile run requires a manual request for one ticket and no other target');
  // A held reconcile is refused, never queued: the queue would start whichever other ticket is ready.
  if (preview) return dispatchPreview(await cycleNow(c, store, options, clients), options.ticket);
  if (!options.manual || options.upstream || options.epic || options.reconcile || options.chain || options.doctor) return cycleNow(c, store, options, clients);
  const run = () => queueManual(c, store, options, clients);
  return options.ticket ? store.exclusive([`manual-ticket:${options.ticket.trim().toUpperCase()}`], run) : run();
}

// A provider narrows automatic selection. Only naming a preset opts into manual-only models.
function dispatchModels(c: Config, instances: Map<string, string>, { model, provider }: Pick<CycleOptions, 'model' | 'provider'>) {
  if (model && model !== 'auto') return c.models.filter(preset => preset.id === model);
  return c.models.filter(preset => preset.automatic && (!provider || instances.get(preset.model.instanceId) === provider));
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
  const outcomes = [result, ...(result.dispatches as Decision[] | undefined ?? [])];
  const hold = outcomes.find(outcome => limitHold(outcome.reason) || outcome.reason === 'no-ready-model' && (outcome.streams as { reason: string; models: { reason: string }[] }[] | undefined)?.some(stream => limitHold(stream.reason) || stream.models.some(model => limitHold(model.reason))));
  if (readContext()?.launched || outcomes.some(outcome => outcome.reason === 'dispatched') || !hold) return result;
  const runtime = clients.runtime ?? openRuntime(c), tracker = clients.tracker ?? openTracker(c);
  if (!clients.tracker) await tracker.connect();
  try {
    const [shell, providers] = await readAll([runtime.snapshot(), runtime.providers()]);
    const instances = new Map(providers.map(provider => [provider.instanceId, provider.driver]));
    const inventoryNow = await inventory(c, tracker, shell.runs, store.jobs(), store, options.ticket?.trim().toUpperCase());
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
    target.note = String(hold.message ?? hold.reason);
    const { plan } = await beginPlan(c, store, runtime, tracker, instances, shell.runs, options, skips(options), { target, tickets: [], queued: true }, clients.currentConfig, clients.decide);
    return queued(plan);
  } finally { if (!clients.tracker) await tracker.close(); }
}

async function cycleNow(c: Config, store: Store, options: CycleOptions, clients: Clients): Promise<Decision> {
  if (clients.github) githubClients.set(store, clients.github);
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
    const jobs = store.jobs();
    const busy = busyProviders(jobs, shell.runs, instances, c.monitoringTimeoutMinutes, c.concurrency, undefined, options);
    const streams: ProviderStream[] = SUPPORTED_PROVIDERS.map(({ driver, key, name }) => ({
      driver, provider: name,
      reason: busy.has(driver) ? c.concurrency[key] === 0 ? 'provider-disabled' : 'provider-running' : 'no-eligible-model',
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
        const hints = clients.backgroundInventory && !options.ticket && !options.doctor ? preparedInventory(c, store) : undefined;
        queue = hints ?? await inventory(c, tracker, shell.runs, store.jobs(), store, options.ticket?.trim().toUpperCase(), { persist: !preview });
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
    if (!preview && !clients.backgroundInventory && !options.ticket && !options.upstream && queueRead) await publishQueue(c, store, tracker, queue);
    // Fully paused: provider status, quota, and the queue stay fresh, nothing is dispatched. With only reviews on, only reviews dispatch.
    if (!ticketsOn && !reviewsOn && !repairsOn) { saveStreams(); return decision('disabled', { streams, eligible: queue.ready.length }); }
    // Repairs and upstream reviews are bounded and time-sensitive, so they go ahead of ticket work; a red base branch goes first.
    const refreshSources = !clients.workKind && !options.dryRun && !options.doctor;
    const cleanupRun = options.reconcile ? await pendingReconcile(c, store, tracker, shell.runs, store.jobs(), options.reconcile, !preview) : undefined;
    if (cleanupRun && 'reason' in cleanupRun) return decision(cleanupRun.reason, { message: cleanupRun.message });
    const reviews = cleanupRun ? [cleanupRun] : options.upstream ? (await pendingReviews(c, store, store.jobSummaries('upstream'), Date.now(), false)).filter(r => r.upstream?.repo === options.upstream!.toLowerCase()) : [
      ...options.manual || (!repairsOn && !options.doctor) ? [] : await pendingRepairs(c, store, store.jobSummaries('repair'), Date.now(), refreshSources),
      ...options.manual || (!reviewsOn && !options.doctor) ? [] : await pendingReviews(c, store, store.jobSummaries('upstream'), Date.now(), refreshSources),
    ];
    if (options.upstream && !reviews.length) return decision('upstream-not-due', { message: 'This repository has no review due. Refresh its status before trying again.' });
    const candidates = ticketsOn ? [...queue.ready] : [];
    if (options.manual && options.ticket && candidates.some(ticket => store.isLocked(`ticket:${ticket.id}`))) return decision('ticket-preparing', { ticket: options.ticket, message: 'Another request is already preparing this ticket.' });
    const skipped = [...queue.skipped];
    const results: Record<string, any>[] = [];
    const claimedProjects = new Set<string>();
    const planned = new Map<string, number>();
    let planningLastProject = store.get('lastProject');
    // Dry runs record nothing, so their would-be runs count against label limits here.
    const started: Pick<Job, 'state' | 'threadId' | 'projectId' | 'labels'>[] = [];
    const labelAvailability = () => {
      if (skip.has('labels')) return (_ticket: Candidate) => true;
      const full = labelCapacity(c, [...store.activeJobs(), ...preparingLabels(store), ...started], shell.runs);
      return (ticket: Candidate) => !full(ticket);
    };
    // CLI callers hold Store.claim across this entire pass; each durable task claim precedes its RPC.
    const free = (m: { driver: string }) => !busy.has(m.driver);
    const launches: Promise<Decision>[] = [];
    while (readyModels.some(free) || (reviews.length && idleModels.some(free))) {
      if (options.manual) await backgroundCheckpoint();
      const labelOpen = labelAvailability();
      const review = reviews[0];
      const assignment = review ? undefined : selectAssignment(candidates.filter(ticket => labelOpen(ticket) && !store.isLocked(`ticket:${ticket.id}`)), readyModels, busy, planningLastProject, c.projects.filter(p => p.enabled).map(p => p.trackerProjectId));
      const discovery = ticketsOn && !review && !options.manual && !queue.ready.length && !skipped.some(s => /difficulty/.test(s.reason));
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
      const scoped: Queue = { ready: assignment ? queue.ready.filter(t => t.id === assignment.ticket.id) : [], skipped: queue.skipped, selected: undefined };
      const attempt = async (): Promise<Decision> => {
        try {
          const result = await dispatchOne(c, store, { ...options, doctor: false, dryRun: options.dryRun || options.doctor, model: selected.preset.id, ticket: assignment?.ticket.key }, { driver: selected.driver, instanceDrivers: instances, skipProjects, inspect: options.doctor, review, shell, queue: scoped, runtime, tracker, currentConfig: clients.currentConfig, unnamed: !options.ticket }, clients);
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
      const execute = () => {
        const run = () => assignment ? store.exclusive([`ticket:${assignment.ticket.id}`], attempt) : attempt();
        return options.manual ? run() : independentOperation(run);
      };
      if (options.manual) {
        const result = await execute(); results.push(result);
        if (result.reason === 'dispatched' || result.reason === 'would-dispatch') return result;
        if (assignment && selectionChanged(result.reason)) candidates.splice(candidates.findIndex(ticket => ticket.id === assignment.ticket.id), 1);
        continue;
      } else {
        // Plan the bounded batch without yielding; durable admissions still recheck every shared limit.
        planned.set(selected.driver, (planned.get(selected.driver) ?? 0) + 1);
        if (assignment) started.push({ state: 'running', threadId: '', projectId: assignment.ticket.projectId, labels: (assignment.ticket.labels ?? []).map(label => label.name) });
        for (const driver of busyProviders(jobs, shell.runs, instances, c.monitoringTimeoutMinutes, c.concurrency, planned)) busy.add(driver);
        launches.push(execute());
      }
      if (review) reviews.shift();
      if (assignment) planningLastProject = assignment.ticket.projectId;
      if (assignment) candidates.splice(candidates.findIndex(ticket => ticket.id === assignment.ticket.id), 1);
    }
    results.push(...await readAll(launches));
    const labelOpen = labelAvailability();
    for (const stream of streams) if (stream.reason === 'ready') stream.reason = candidates.length && !candidates.some(labelOpen) ? 'label-limit' : queue.ready.length ? 'difficulty-limit' : skipped.some(s => /difficulty/.test(s.reason)) ? 'needs-classification' : 'no-eligible-ticket';
    const reason = options.doctor ? 'doctor' : results.some(r => r.reason === 'dispatched') ? 'dispatched'
      : results.some(r => r.reason === 'would-dispatch') ? 'would-dispatch'
      : options.upstream || options.reconcile ? results.at(-1)?.reason ?? 'no-eligible-model' : options.manual ? candidates.length && !candidates.some(labelOpen) ? 'label-limit' : 'no-eligible-ticket' : !ticketsOn ? results.at(-1)?.reason ?? 'disabled' : streams.every(s => s.reason === 'provider-running') ? 'autonomous-job-running' : 'watching-streams';
    saveStreams();
    // Verify both review modes for each configured provider, independent of queue state.
    const triageSandbox = options.doctor && c.triage ? await triageDoctor(c, runtime) : undefined;
    if (options.manual && (queue.ready.length || options.reconcile) && !readyModels.length && !results.length) return decision('no-ready-model', { streams, eligible: queue.ready.length, message: 'No configured model is ready. ' + streams.flatMap(stream => stream.models.length ? stream.models.map(model => `${model.name}: ${model.reason}`) : [`${stream.provider}: ${stream.reason === 'provider-disabled' ? 'provider limit is Off' : stream.reason === 'provider-running' ? 'provider limit is full' : 'no automatic model configured'}`]).join('; ') });
    // A named review or reconcile ends on its own attempt, so its refusal keeps that attempt's explanation.
    const named = (options.upstream || options.reconcile) && results.at(-1)?.message ? { message: results.at(-1)!.message } : {};
    return decision(reason, { streams, dispatches: results, skipped, eligible: queue.ready.length, ...named, ...triageSandbox ? { triageSandbox } : {} });
  } finally { if (ownsTracker) await tracker.close(); }
}

function discoveryAvailable(project: Project, jobs: Job[], store: Store, skipProjects = new Set<string>()) {
  return project.enabled && !skipProjects.has(project.trackerProjectId) && !jobs.some(job => job.projectId === project.trackerProjectId && job.kind === 'discovery' && !['complete', 'dismissed'].includes(job.state)) && Number(store.get(`discoveryAfter:${project.trackerProjectId}`) ?? 0) <= Date.now();
}

// A reconcile starts only for an identified ticket the queue refuses, and never beside another open run for it.
async function pendingReconcile(c: Config, store: Store, tracker: Tracker, threads: readonly RuntimeRun[], jobs: Pick<Job, 'state' | 'ticketKey'>[], key: string, persist: boolean): Promise<PendingReview | { reason: string; message: string }> {
  const ticketKey = key.trim().toUpperCase(), project = c.projects.find(p => ticketKey.startsWith(`${p.key}-`));
  if (!/^[A-Z0-9]+-\d+$/.test(ticketKey) || !project) throw new Error('Ticket project is not configured in the factory settings');
  if (jobs.some(job => job.ticketKey === ticketKey && !['complete', 'dismissed'].includes(job.state))) return { reason: 'reconcile-running', message: `${ticketKey} already has an open run.` };
  const held = (await inventory(c, tracker, threads, store.jobs(), store, ticketKey, { persist })).skipped.find(s => s.key === ticketKey);
  if (!held?.id) return { reason: 'reconcile-not-needed', message: held?.reason ?? `${ticketKey} can start normally.` };
  const task = held.ticket ?? await tracker.task(held.id, project.trackerProjectId);
  const evidence = held.evidence ?? { threads: [], refs: [], openPR: false };
  return { project, reconcile: { taskId: held.id, ticketKey, title: task.title ?? '', labels: (task.labels ?? []).map(label => label.name), reason: held.reason, ...evidence, ...(held.conflict ? {} : { investigateState: true }) } };
}

const selectionChanged = (reason: string) => ['ticket-changed-before-dispatch', 'ticket-order-or-eligibility-changed', 'ticket-preparing', 'no-eligible-ticket', 'label-limit'].includes(reason);

// Prepared rows are selection hints. The shared final boundary still authorizes the selected ticket.
function preparedInventory(c: Config, store: Store): Queue | undefined {
  let value: unknown;
  try { value = JSON.parse(store.get('upNext') ?? 'null'); } catch { return; }
  const rows = z.object({ tickets: z.array(z.unknown()), held: z.array(z.object({ key: z.string(), reason: z.string() })) }).safeParse(value);
  if (!rows.success) return;
  const rowSchema = z.object({ id: z.string(), key: z.string(), projectId: z.string(), title: z.string(), priority: z.string(), createdAt: z.string(), difficulty: z.enum(['low', 'med', 'high']), automationReady: z.literal(true), labelRank: z.number().nullable().optional(), labels: z.array(z.string()), after: z.array(z.string()) });
  const ready: Candidate[] = [], owned = taskOwners(store.activeJobs()), running = runningPlanHold(store);
  for (const row of rows.data.tickets) {
    const parsed = rowSchema.safeParse(row);
    if (!parsed.success) return; // Older projections are warmed once, not silently reinterpreted.
    const task = parsed.data;
    if (owned.has(task.id) || running(task) || task.after.length || !c.projects.some(project => project.enabled && project.trackerProjectId === task.projectId && task.key.startsWith(project.key + '-'))) continue;
    ready.push({ ...task, labelRank: task.labelRank ?? undefined, labels: task.labels.map(name => ({ name })) });
  }
  return { ready, skipped: rows.data.held, selected: undefined };
}

async function dispatchOne(c: Config, store: Store, options: CycleOptions, plan?: { driver: string; instanceDrivers: Map<string, string>; skipProjects: Set<string>; inspect?: boolean; review?: PendingReview; shell?: RuntimeSnapshot; queue?: Queue; runtime?: Runtime; tracker?: Tracker; currentConfig?: () => Config; unnamed?: boolean }, clients: Clients = {}, activePlanId?: string, previewPlan?: { epic: boolean; jobs: Parameters<typeof fullLabel>[1] }): Promise<Decision> {
  const preview = options.manual && options.dryRun;
  const recordDecision = clients.decide ?? store.decisionRecorder({ workKind: clients.workKind ?? 'tickets', providerDriver: clients.providerDriver, manual: options.manual && !options.continuation });
  const preset = options.model && options.model !== 'auto' ? c.models.find(p => p.id === options.model) : undefined;
  if (options.model && options.model !== 'auto' && !preset) throw new Error('Unknown model; select a configured model');
  if (!preset) throw new Error('Select a configured model');
  if (!options.manual && !plan) throw new Error('Automatic work requires a provider plan');
  const skip = skips(options);
  const ticketKey = options.ticket?.trim().toUpperCase();
  if (ticketKey && ((!options.manual && !plan) || !/^[A-Z0-9]+-\d+$/.test(ticketKey))) throw new Error('Enter a ticket key such as APP-123');
  if (ticketKey && !c.projects.some(p => ticketKey.startsWith(`${p.key}-`))) throw new Error('Ticket project is not configured in the factory settings');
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
    const jobs = store.jobs();
    const running = jobs.filter(j => ['running', 'dispatching'].includes(j.state));
    const parked = jobs.filter(j => j.state === 'waiting');
    const planDismissed = new Set(activePlanId ? store.plan(activePlanId)?.dismissed : undefined);
    const driver = plan?.driver ?? instances.get(preset.model.instanceId);
    const queued = ticketKey && queuedPlan(store, ticketKey);
    if (queued && queued.id !== activePlanId) return decision('ticket-queued', { ticket: ticketKey, planId: queued.id, message: 'Ticket has a queued run. Cancel it before starting with different choices.' });
    const providerBusy = driver && busyProviders(jobs, shell.runs, instances, c.monitoringTimeoutMinutes, c.concurrency, undefined, options).has(driver);
    const providerHold = () => decision(c.concurrency[providerKey(driver ?? 'claudeAgent')] === 0 ? 'provider-disabled' : 'provider-running', { driver });
    if (providerBusy && !ticketKey) return providerHold();
    const cleanupRun = !plan?.review && options.reconcile ? await pendingReconcile(c, store, tracker, shell.runs, jobs, options.reconcile, !preview) : undefined;
    if (cleanupRun && 'reason' in cleanupRun) return decision(cleanupRun.reason, { message: cleanupRun.message });
    const review = plan?.review ?? cleanupRun ?? (options.upstream ? (await pendingReviews(c, store, jobs, Date.now(), false)).find(r => r.upstream?.repo === options.upstream!.toLowerCase()) : undefined);
    if (options.upstream && !review) return decision('upstream-not-due', { message: 'This repository has no review due. Refresh its status before trying again.' });
    // A review needs no ticket queue, so ticket-only reads cannot block it.
    const queue = plan?.queue ?? (clients.backgroundInventory && options.manual && !ticketKey && !review && !options.doctor ? preparedInventory(c, store) : undefined) ?? (review && !plan?.inspect ? { ready: [], skipped: [], selected: undefined } as Queue : await inventory(c, tracker, shell.runs, jobs, store, ticketKey, { persist: !preview, ignoredDone: planDismissed }));
    const discovery = !ticketKey && !options.manual && !review;
    if (discovery && (queue.ready.length || queue.skipped.some(s => /difficulty/.test(s.reason)))) return decision('ticket-work-takes-priority');
    queue.ready = queue.ready.filter(t => acceptsDifficulty(preset, t));
    // Label limits bind every start except a manual one, or a chain started as one, with them overridden.
    const labelGated = !skip.has('labels');
    if (labelGated && !ticketKey && !review) {
      const full = labelCapacity(c, [...jobs, ...preparingLabels(store)], shell.runs), open = queue.ready.filter(ticket => !full(ticket));
      if (queue.ready.length && !open.length) return decision('label-limit', { message: 'Every eligible ticket is waiting for a free label slot' });
      queue.ready = open;
    }
    if (!discovery && !review && !queue.ready.length) {
      const chained = options.manual && ticketKey ? await chainResponse(c, store, runtime, tracker, instances, shell.runs, options, queue, skip, decision, clients.currentConfig ?? plan?.currentConfig, recordDecision) : undefined;
      return chained ?? decision('no-eligible-ticket', { ticket: ticketKey, skipped: queue.skipped, message: 'Ticket must be classified, within the model difficulty limit, SF-ready, unblocked, and not already owned.' });
    }
    if (providerBusy) return providerHold();
    // A chain continuation is still user-authorized work, but it starts later and on its own, so only the chain's recorded overrides waive the automatic quota and idle policy.
    // An agent's request is not the owner's, so it keeps the automatic reserve and idle policy too.
    const manualPolicy = !!options.manual && !options.continuation && !options.agent;
    const quotaBaseline = store.instanceReservations(preset.model.instanceId);
    const readSelectedQuota = (refresh = false) => {
      const live = liveModelQuota(runtime, c, quotaBaseline, preset.id, manualPolicy);
      return live ? Promise.resolve(live) : readModelQuota(runtime, c, store.instanceReservations(preset.model.instanceId), preset.id, manualPolicy, refresh);
    };
    const quota = await readSelectedQuota();
    if (plan && quota.driver !== plan.driver || options.provider && quota.driver !== options.provider) return decision('provider-mapping-changed');
    const isManualCodex = manualPolicy && quota.provider === 'Codex';
    // Reviews do not wait for idle time, so they never read (or fail on) personal activity.
    const readActivity = async (threads: readonly RuntimeRun[]) => review || isManualCodex || skip.has('idle') ? { active: false, last: '', idleMinutes: Infinity }
      : personalActivity(runtime, threads, store.jobs(), store, c.monitoringTimeoutMinutes, quota.driver, instances, !preview);
    const activity = await readActivity(shell.runs);
    const gate = !quota.hasAllowance ? isManualCodex ? 'codex-quota-exhausted' : 'quota-exhausted'
      : !skip.has('reserve') && !quota.allowed ? discovery ? 'discovery-quota-reserve' : 'quota-reserve'
      : c.maxWaitingPRs !== null && parked.length >= c.maxWaitingPRs ? 'waiting-cap'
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
      const reservations = () => JSON.stringify(store.instanceReservations(preset.model.instanceId));
      const quotaGeneration = reservations(), streamingQuota = !!runtime.provider && !!runtime.peekProvider?.(preset.model.instanceId), streamingShell = !!runtime.peekSnapshot?.();
      const trackerRevision = tracker.generations?.();
      // Each final phase owns fresh snapshots; only independent reads overlap. Artifact cache writes stay after the reads.
      let { fresh, currentQuota, checked, currentActivity, artifacts, space } = await backgroundRead(async () => {
        const [fresh, currentQuota, checked, space] = await readAll([
          runtime.snapshot(false, true),
          readSelectedQuota(true),
          (async () => {
            if (!queue.selected) return undefined;
            const reader = taskReader(c, tracker, { ignoredDone: planDismissed });
            const rootId = queue.selected.id, watched = new Set<string>([rootId]);
            const rules = dependencyRules(async id => { watched.add(id); return relationsSchema.parse(await tracker.relations(id, true, id === rootId, await reader.task(id))); }, async id => reader.done(await reader.task(id)));
            const [task, blockers, children, prs, refs] = await readAll([
              reader.task(queue.selected.id), rules.blockersOf(queue.selected.id), rules.openChildren(queue.selected.id), openPullRequests(project!, store, true), repositoryRead(store, `refs:${project!.repoPath}`, () => git(project!.repoPath, ['for-each-ref', '--format=%(refname)\t%(objectname)', 'refs/heads', 'refs/remotes']), true),
            ]);
            // Prepared rows can predate the setting or the ticket's membership, so an unnamed start judges the fresh ticket.
            const epics = (!options.ticket || plan?.unnamed) && c.holdEpicTicketsUntilStarted && task.epicId ? await epicCatalog(tracker, true).catch(() => undefined) : undefined;
            return { task, labels: task.labels ?? [], blockers, children, prs, refs, epics, projects: reader.projects, tickets: new Set([...watched, ...reader.ids]) };
          })(),
          // Read with the other final snapshots; the verdict below stays inside the synchronous admission checks.
          c.minFreeSpaceBytes ? availableBytes(project!.repoPath).then(bytes => ({ bytes }), (error: unknown) => ({ error })) : Promise.resolve(undefined),
        ]);
        const [artifacts, currentActivity] = await readAll([
          checked && queue.selected ? ticketArtifacts(project!, queue.selected.key, checked.task.id, fresh.runs, store.jobs(), store, Promise.resolve(checked.prs), !preview) : Promise.resolve(undefined),
          readActivity(fresh.runs),
        ]);
        return { fresh, currentQuota, checked, artifacts, currentActivity, space };
      });
      const currentJobs = store.jobSummaries();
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
      const latestQuota = liveModelQuota(runtime, c, quotaBaseline, preset.id, manualPolicy);
      if (streamingQuota && !latestQuota) continue;
      if (latestQuota) currentQuota = latestQuota;
      else if (reservations() !== quotaGeneration) continue;
      const selected = queue.selected, selectionProject = project;
      const refusal = selected && (() => {
        const readinessOk = checked?.task.readiness?.ready === true
          || (planDismissed.size > 0 && !!checked?.task.readiness?.reasons.length && checked.task.readiness.reasons.every(r => r.code === 'dependency' && !!r.ticketId && planDismissed.has(r.ticketId)));
        if (!checked || checked.task.projectId !== selectionProject.trackerProjectId || `${selectionProject.key}-${checked.task.number}` !== selected.key || !selectionProject.readyStatuses.includes(checked.task.status) || taskHold(checked.task) || !readinessOk) return { reason: 'ticket-changed-before-dispatch' };
        // An Epic can also start after this pass read the queue. Its choices win over unnamed selection.
        const heldForEpic = (!options.ticket || plan?.unnamed) && epicHold(c, store, checked.epics)(checked.task);
        if (heldForEpic) return { reason: 'ticket-changed-before-dispatch', message: heldForEpic };
        const { task, blockers, children } = checked, key = selected.key;
        let difficulty: Candidate['difficulty'];
        try { difficulty = taskDifficulty(task); } catch { difficulty = undefined; }
        if (difficulty !== selected.difficulty || !acceptsDifficulty(preset, { ...selected, difficulty })) return { reason: 'ticket-changed-before-dispatch', message: "The ticket's difficulty changed." };
        if (blockers === 'cycle' || blockers.length || children.length) return { reason: 'ticket-changed-before-dispatch', message: 'The ticket gained a blocker or an unfinished child.' };
        if (!artifacts || artifacts.openPR || branchConflict(key, checked.refs, artifacts.branches) || currentJobs.some(job => job.taskId === task.id && !['complete', 'dismissed'].includes(job.state)) || threadsReferencingTicket(fresh.runs, selectionProject.runtimeProjectId, key).some(thread => !artifacts.inactiveThreads.has(thread.id))) return { reason: 'ticket-order-or-eligibility-changed' };
        if (tracker.realtime && (!tracker.projectSynchronized!(selectionProject.trackerProjectId) || !tracker.unchanged!(trackerRevision!, checked.projects, checked.tickets))) return { reason: 'ticket-changed-before-dispatch', message: 'Kanvil changed or disconnected during final validation.' };
        const labelJobs = previewPlan ? [...currentJobs, ...previewPlan.jobs] : currentJobs;
        const full = labelGated && fullLabel(c, labelJobs, fresh.runs, { ...selected, labels: checked.labels });
        if (full) return { reason: 'label-limit', message: `Waiting for a free ${full} slot` };
      })();
      if (refusal) {
        queue.ready = queue.ready.filter(candidate => candidate.id !== selected!.id);
        const next = !ticketKey && !discovery && pickTicket();
        const nextProject = next && c.projects.find(project => project.trackerProjectId === next.projectId);
        if (next && nextProject) { queue.selected = next; project = nextProject; continue; }
        return decision(refusal.reason, refusal);
      }
      if (plan && currentQuota.driver !== plan.driver || options.provider && currentQuota.driver !== options.provider) return decision('provider-mapping-changed');
      const currentManualCodex = manualPolicy && currentQuota.provider === 'Codex';
      if (!currentQuota.hasAllowance) return decision(currentManualCodex ? 'codex-quota-exhausted' : 'quota-exhausted', { quota: currentQuota });
      if (c.maxWaitingPRs !== null && currentJobs.filter(job => job.state === 'waiting').length >= c.maxWaitingPRs) return decision('waiting-cap');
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
      // A reconcile can deliver its ticket's work, so the ticket's label slots bind it like a ticket start.
      const reconcileLabel = review?.reconcile && labelGated && fullLabel(c, currentJobs, fresh.runs, { projectId: project.trackerProjectId, labels: review.reconcile.labels.map(name => ({ name })) });
      if (reconcileLabel) return decision('label-limit', { message: `Waiting for a free ${reconcileLabel} slot` });
      if (JSON.stringify((clients.currentConfig ?? plan?.currentConfig ?? loadConfig)()) !== JSON.stringify(c)) return decision('configuration-changed-before-dispatch');
      if (activePlanId) {
        const currentPlan = store.plan(activePlanId);
        if (queue.selected && currentPlan?.dismissed?.includes(queue.selected.id)) return decision('plan-ticket-dismissed-before-dispatch');
        if (currentPlan?.state !== 'active') return decision('plan-cancelled-before-dispatch');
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
      const job: Job = { id, providerDriver: currentQuota.driver, modelSelection: selectedModel, modelReason, ...(queue.selected?.difficulty ? { difficulty: queue.selected.difficulty } : {}), kind, ...(review?.upstream ? { upstream: review.upstream } : {}), ...(review?.repair ? { repair: review.repair } : {}), projectId: project.trackerProjectId, taskId: queue.selected?.id ?? review?.reconcile?.taskId ?? null, ticketKey: queue.selected?.key ?? review?.reconcile?.ticketKey ?? null, ...(queue.selected?.title ? { title: queue.selected.title } : {}), threadId: randomUUID(), messageId: randomUUID(), createdAt: now, state: 'dispatching', reason: 'Dispatch prepared', lastPersonalActivity: null, reportPath: join(c.stateDir, 'reports', `${id}.json`), command: null, prUrls: [], completedAt: null };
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
      const u = job.upstream, r = job.repair;
      const title = job.kind === 'ticket' ? `Factory: ${job.ticketKey}` : job.kind === 'reconcile' ? `Factory reconcile: ${job.ticketKey}` : u ? `Upstream review: ${u.name} ${u.base}..${u.candidate}` : r ? `CI repair: ${project.name} ${r.workflow} run ${r.runId}` : `Factory discovery: ${project.name}`;
      // Ticket branches carry the ticket's kind (fix, feat, perf, ...) so release tooling can bump versions from them.
      // Keep the final native ticket metadata with the job for status and filtering.
      const branch = job.kind === 'ticket' ? `${branchKind(checked?.labels ?? queue.selected?.labels ?? [])}/${job.ticketKey}-factory-${id.slice(0, 8)}` : `${job.kind === 'repair' ? 'fix' : 'chore'}/factory-${job.kind}-${id.slice(0, 8)}`;
      // T3 creates the worktree from the project's workspace root, which must match project.repoPath (checked above).
      const launch = prepared.prepare({ id: job.threadId, projectId: project.runtimeProjectId, title,
        model: selectedModel, mode: c.runtimeMode, baseRef: project.baseBranch, branch,
        messageId: job.messageId, prompt: promptFor(job, project, c, manualPolicy),
      });
      job.branch = branch; job.command = launch.command;
      job.requestId = options.requestId;
      prepared.check();
      const context = readContext();
      if (context) context.own({ jobId: job.id, threadId: job.threadId }, () => store.save(job));
      else store.save(job); // Durable ownership precedes the external write, including ambiguous timeouts.
      clearPreparation?.(); // The durable job now accounts for its labels; do not count it twice.
      store.set('lastProject', project.trackerProjectId);
      if (job.kind === 'discovery') store.set(`discoveryLast:${project.trackerProjectId}`, String(Date.now()));
      await launch.launch();
      const accepted = store.job(job.id)!; accepted.reason = 'T3 accepted dispatch'; store.save(accepted);
      return decision('dispatched', { jobId: job.id, threadId: job.threadId, project: project.name, projectId: project.trackerProjectId, ticket: job.ticketKey, upstream: job.upstream, repair: job.repair, model: selectedModel.model, modelReason, difficulty: job.difficulty, quota: currentQuota });
    }
  } finally { releaseTicket?.(); await prepared?.close(); if (ownsTracker) await tracker.close(); }
}

// Ask T3 to stop a run's thread; the next pass reconciles the job from T3.
export async function stopJob(c: Config, store: Store, runtime: Runtime, jobId: string) {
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
  if (!found) throw new Error(`No run ${jobId}; check the run ID in factory status`);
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
    await dismissJob(store, job, 'Dismissed by job-dismiss because its T3 thread was deleted', job.thread);
    return { ok: true, jobId, ...ticket ? { ticket } : {} };
  });
}
// The ticket goes back before the run is dismissed, so a failure leaves the run and its claim for a retry.
async function returnTicketToReady(c: Config, tracker: Tracker, job: Job, reason = 'Dismissed because its T3 thread was deleted') {
  const project = projectFor(c, job), ready = project.readyStatuses[0], key = job.ticketKey ?? job.taskId!;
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
      await tracker.recoverClaim(project.trackerProjectId, task.id, { ...task.claim ? { claimId: task.claim.id } : {}, reason: `Factory run ${job.id}: ${reason}`, reschedule: true, expectedVersion: task.version! }, requestId);
    } else await tracker.updateTicket(project.trackerProjectId, task.id, task.version!, { status: ready }, requestId);
  } catch (error) { throw new Error(`${key} was not reset; the run keeps its claim: ${safeError(error)}`); }
  const readback = await tracker.task(job.taskId!, project.trackerProjectId);
  if (readback.status !== ready) throw new Error(`${key} reads back as ${readback.status}, not ${ready}; the run keeps its claim`);
  return { key, status: ready, changed: true };
}

// Chains ------------------------------------------------------------------------------------------
// Reads tickets and tells whether they are finished, for configured projects and, through their columns, any other.
// `cached` serves display reads from the live projection; admission always reads fresh.
function taskReader(c: Config, tracker: Tracker, { cached = false, ignoredDone }: { cached?: boolean; ignoredDone?: ReadonlySet<string> } = {}) {
  const tasks = new Map<string, Promise<Ticket>>(), columns = new Map<string, Promise<string[]>>(), projects = new Set<string>();
  const relationReads = new Map<string, Promise<z.infer<typeof relationsSchema>>>();
  const task = (id: string) => cachedRead(tasks, id, () => (cached ? tracker.task(id, undefined, true).then(task => tracker.eligibleTask(task)) : tracker.task(id)).then(task => { projects.add(task.projectId); return task; }));
  // The fresh path hands over the ticket it already read, so the relations read does not request it again.
  const relations = (id: string) => cachedRead(relationReads, id, () => (cached ? tracker.relations(id, false) : task(id).then(known => tracker.relations(id, true, true, known))).then(r => relationsSchema.parse(r)));
  const done = async (t: Ticket) => {
    if (ignoredDone?.has(t.id) || t.status === 'cancelled') return true;
    const p = c.projects.find(p => p.trackerProjectId === t.projectId);
    if (p) return p.doneStatuses.includes(t.status);
    if (!columns.has(t.projectId)) columns.set(t.projectId, tracker.columns(t.projectId).then(r => z.array(z.object({ slug: z.string(), isFinal: z.boolean() }).passthrough()).parse(r).filter(c => c.isFinal).map(c => c.slug)));
    return (await columns.get(t.projectId)!).includes(t.status);
  };
  const node = async (t: Ticket): Promise<PlanTicket> => {
    const p = c.projects.find(p => p.trackerProjectId === t.projectId), labels = t.labels ?? [];
    let difficulty: PlanTicket['difficulty'];
    try { difficulty = taskDifficulty(t); } catch { /* reported when it is its turn */ }
    const refusal = p ? ticketStateBlock(p, t) : 'Its project is not included in the factory';
    return { id: t.id, key: p ? `${p.key}-${t.number}` : t.key ?? `#${t.number}`, title: t.title, projectId: t.projectId, status: t.status, priority: t.priority, createdAt: t.createdAt, difficulty, automationReady: t.automationReady, hold: automationHold(t) || undefined, launchBlock: refusal ? { reason: refusal } : undefined, labels: labels.map(label => label.name), labelRank: p ? ticketLabelRank(labels, p.priorityLabels) : undefined, runnable: !!p, blockedBy: [], done: await done(t), ...t.readiness ? { readiness: t.readiness } : {} };
  };
  return { task, relations, done, node, projects, get ids() { return tasks.keys(); } };
}
// Every unfinished ticket that must finish before `rootId` may start: its blockers, their blockers, a parent's blockers, and an umbrella's children.
// Several roots are walked as one graph: each root joins the result, and a root that blocks another is its blocker like any other.
export async function blockerTree(c: Config, tracker: Tracker, root: string): Promise<{ target: PlanTicket; tickets: PlanTicket[] }>;
export async function blockerTree(c: Config, tracker: Tracker, roots: string[], reader?: ReturnType<typeof taskReader>): Promise<{ tickets: PlanTicket[] }>;
export async function blockerTree(c: Config, tracker: Tracker, roots: string | string[], reader = taskReader(c, tracker)): Promise<{ target?: PlanTicket; tickets: PlanTicket[] }> {
  const nodes = new Map<string, PlanTicket>(), seen = new Set<string>();
  const ensure = async (id: string) => { if (!nodes.has(id)) nodes.set(id, await reader.node(await reader.task(id))); return nodes.get(id)!; };
  const require = async (attach: PlanTicket, id: string) => {
    if (await reader.done(await reader.task(id))) return;
    const b = await ensure(id);
    if (b.id !== attach.id && !attach.blockedBy.includes(b.id)) attach.blockedBy.push(b.id);
    await visit(b.id, b);
  };
  const visit = async (id: string, attach: PlanTicket) => {
    const key = `${id}:${attach.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    for (const r of await reader.relations(id)) {
      if (r.relationType === 'blocks' && r.targetTaskId === id) await require(attach, r.sourceTaskId);
      else if (r.relationType === 'subtask' && r.targetTaskId === id) await visit(r.sourceTaskId, attach); // a parent's blockers block its subtasks
      else if (r.relationType === 'subtask' && r.sourceTaskId === id && attach.id === id) { // an umbrella waits for its children; they do not wait for each other
        await require(attach, r.targetTaskId);
        if (attach.blockedBy.includes(r.targetTaskId)) attach.umbrella = true;
      }
    }
  };
  if (Array.isArray(roots)) {
    for (const id of roots) await visit(id, await ensure(id));
    return { tickets: [...nodes.values()] };
  }
  const target = await ensure(roots);
  await visit(roots, target);
  return { target, tickets: [...nodes.values()].filter(t => t.id !== roots) };
}
const byPlanPriority = (a: PlanTicket, b: PlanTicket) => compareTicketPriority(a, b) || a.createdAt.localeCompare(b.createdAt) || a.key.localeCompare(b.key);
// Tickets of a chain that could start now: unfinished, not dismissed, unblocked, not already owned by an open run. The target waits for every other ticket.
export function chainReady(plan: Pick<Plan, 'target' | 'tickets' | 'dismissed'>, jobs: Job[]) {
  const owned = new Set(jobs.filter(j => !['complete', 'dismissed'].includes(j.state)).map(j => j.taskId));
  const dismissed = new Set(plan.dismissed);
  const settled = (t: PlanTicket) => t.done || dismissed.has(t.id);
  const byId = new Map(planTickets(plan).map(t => [t.id, t]));
  const free = (t: PlanTicket) => !settled(t) && !owned.has(t.id) && t.blockedBy.every(id => { const b = byId.get(id); return !b || settled(b); });
  return [...plan.tickets.filter(free), ...(plan.target && plan.tickets.every(settled) && free(plan.target) ? [plan.target] : [])].toSorted(byPlanPriority);
}
function planPreview(plan: Pick<Plan, 'target' | 'tickets' | 'dismissed'>, wouldStart: string[]) {
  const dismissed = new Set(plan.dismissed);
  const wouldWait = planTickets(plan).filter(ticket => !ticket.done && !dismissed.has(ticket.id) && !wouldStart.includes(ticket.key)).map(ticket => ticket.key);
  return { wouldStart, wouldWait };
}
// A blocked manual ticket: describe its chain, run the first runnable blocker, or start the whole chain.
async function chainResponse(c: Config, store: Store, runtime: Runtime, tracker: Tracker, instances: Map<string, string>, threads: readonly RuntimeRun[], options: CycleOptions, queue: Pick<Queue, 'skipped'>, skip: Set<OverridableLimit>, decision: (reason: string, extra?: Record<string, unknown>) => Decision, currentConfig?: () => Config, decide?: ReturnType<Store['decisionRecorder']>): Promise<Decision | undefined> {
  const ticketKey = options.ticket!.trim().toUpperCase();
  const blocked = queue.skipped.find(s => s.key === ticketKey && s.id && /blocker|Umbrella/.test(s.reason));
  if (!blocked?.id) return undefined;
  const tree = await blockerTree(c, tracker, blocked.id);
  const count = tree.tickets.length;
  if (!options.chain) return decision('blocked-ticket-plan-required', { ticket: ticketKey, tree, ...(options.dryRun && planPreview(tree, [])), message: `${ticketKey} waits on ${plural(count, 'unfinished ticket')}. Run the first one that can start, or the whole chain and then ${ticketKey}.` });
  const run = (opts: CycleOptions): Promise<Decision> => opts.model && opts.model !== 'auto' ? dispatchOne(c, store, opts, undefined, { runtime, tracker, currentConfig, decide }) : cycle(c, store, opts, { runtime, tracker, currentConfig, decide });
  if (options.chain === 'first') {
    const pick = chainReady(tree, store.jobs()).find(t => t.runnable && t.id !== tree.target.id);
    if (!pick) return decision('chain-nothing-runnable', { ticket: ticketKey, tree, ...(options.dryRun && planPreview(tree, [])), message: `Nothing in the chain to ${ticketKey} can start right now.` });
    const result = await run({ ...options, chain: undefined, ticket: pick.key });
    return { ...result, ...(options.dryRun && planPreview(tree, result.reason === 'would-dispatch' ? [pick.key] : [])), chain: { target: ticketKey, picked: pick.key } };
  }
  const { plan, dispatches, started, preview } = await beginPlan(c, store, runtime, tracker, instances, threads, options, skip, tree, currentConfig, decide);
  if (preview) return decision('would-dispatch', { ticket: ticketKey, ...preview, dispatches, message: `Would start a chain to ${ticketKey} with ${plural(count, 'ticket')} ahead.` });
  return decision('plan-started', { ticket: ticketKey, planId: plan.id, plan: store.plan(plan.id), dispatches, message: `Chain to ${ticketKey} started: ${started} of ${count} ticket${count === 1 ? '' : 's'} running now, the rest as they unblock.` });
}
// Durable before its first launch, and saved before the first await so a caller's checks stay atomic with it.
async function beginPlan(c: Config, store: Store, runtime: Runtime, tracker: Tracker, instances: Map<string, string>, threads: readonly RuntimeRun[], options: CycleOptions, skip: Set<OverridableLimit>, contents: Pick<Plan, 'target' | 'epic' | 'tickets' | 'queued'>, currentConfig?: () => Config, decide?: ReturnType<Store['decisionRecorder']>) {
  const plan: Plan = { requestId: options.requestId, id: randomUUID(), createdAt: new Date().toISOString(), ...contents, model: options.model ?? 'auto', ...(options.provider ? { provider: options.provider } : {}), ...(options.agent ? { agent: true as const } : {}), overrideLimits: [...skip], state: 'active' };
  if (options.dryRun) {
    const dispatches = await dispatchPlan(c, store, runtime, tracker, instances, threads, plan, { dryRun: true, currentConfig, decide });
    const wouldStart = dispatches.flatMap(result => result.reason === 'would-dispatch' && typeof result.ticket === 'string' ? [result.ticket] : []);
    return { plan, dispatches, started: wouldStart.length, preview: planPreview(plan, wouldStart) };
  }
  const context = readContext();
  if (context) context.own({ planId: plan.id }, () => store.savePlan(plan));
  else store.savePlan(plan);
  const dispatches = contents.queued ? [] : await runPlans(c, store, runtime, tracker, instances, threads, plan.id, undefined, currentConfig, decide);
  return { plan, dispatches, started: dispatches.filter(d => d.reason === 'dispatched').length };
}

// Epics --------------------------------------------------------------------------------------------
// An Epic's unfinished members and everything they wait for. A cancelled ticket counts as finished, so it cannot stall the group.
async function epicTree(c: Config, tracker: Tracker, epicId: string, cached = false, fresh = false) {
  if (!tracker.epicTickets) throw new TicketNotFound(`${tracker.name} has no Epics`);
  const { tickets: members, restrictedCount } = await tracker.epicTickets(epicId, fresh);
  const reader = taskReader(c, tracker, { cached }), memberIds = new Set(members.map(member => member.id));
  const open = (await readAll(members.map(async member => await reader.done(member) ? [] : [member.id]))).flat();
  const { tickets } = await blockerTree(c, tracker, open, reader);
  return { tickets: tickets.map(ticket => memberIds.has(ticket.id) ? ticket : { ...ticket, outside: true }), restrictedCount, memberIds };
}
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
// The one answer to whether an Epic may start, for the start path and for status.epics. Overrides never waive it.
function epicStartBlock(c: Config, epic: Pick<Epic, 'title' | 'archived'>, tickets: PlanTicket[], restrictedCount: number, running: boolean) {
  if (epic.archived) return { reason: 'epic-archived', message: `Epic ${epic.title} is archived.` };
  if (running) return { reason: 'epic-already-running', message: `Epic ${epic.title} is already running.` };
  const open = tickets.filter(ticket => !ticket.done);
  const excluded = open.filter(ticket => !ticket.runnable).map(ticket => ({ key: ticket.key, project: c.projects.find(project => project.trackerProjectId === ticket.projectId)?.name ?? ticket.key.match(/^([A-Z0-9]+)-\d+$/)?.[1] ?? ticket.projectId }));
  // A held umbrella's work runs through its children, so only its own ticket waits. Launches still refuse it.
  const held = open.filter(ticket => ticket.runnable && ticket.hold && !ticket.umbrella);
  if (excluded.length || restrictedCount || held.length) return {
    reason: excluded.length ? 'epic-project-not-included' : restrictedCount ? 'epic-restricted-tickets' : 'epic-tickets-not-ready', tickets: excluded, restrictedCount,
    message: [
      excluded.length ? `Epic ${epic.title} has unfinished tickets in projects the factory does not run: ${excluded.map(ticket => `${ticket.key} (${ticket.project})`).join(', ')}.` : '',
      restrictedCount ? `Epic ${epic.title} has ${plural(restrictedCount, 'ticket')} in projects the factory cannot read.` : '',
      held.length ? `Epic ${epic.title} has tickets the factory will not start: ${held.map(ticket => `${ticket.key} (${ticket.hold})`).join(', ')}.` : '',
    ].filter(Boolean).join(' '),
  };
  if (!open.length) return { reason: 'epic-no-unfinished', message: `Epic ${epic.title} has no unfinished tickets.` };
  return null;
}
// Reads run before the verdict, and the verdict and the saved plan share a synchronous step, so simultaneous starts make one plan.
async function startEpic(c: Config, store: Store, runtime: Runtime, tracker: Tracker, instances: Map<string, string>, threads: readonly RuntimeRun[], options: CycleOptions, skip: Set<OverridableLimit>, decision: (reason: string, extra?: Record<string, unknown>) => Decision, currentConfig?: () => Config, decide?: ReturnType<Store['decisionRecorder']>): Promise<Decision> {
  if (options.model && options.model !== 'auto' && !c.models.some(model => model.id === options.model)) throw new Error('Unknown model; select a configured model');
  // A start acts on fresh readings, never on the client's cached ones.
  const epic = (await epicCatalog(tracker, true)).find(epic => epic.id === options.epic);
  if (!epic) return decision('epic-not-found', { epic: options.epic, message: 'Kanvil has no such Epic in the configured workspaces.' });
  const { tickets, restrictedCount } = await epicTree(c, tracker, epic.id, false, true);
  const block = epicStartBlock(c, epic, tickets, restrictedCount, activeEpicPlans(store).some(plan => plan.epic!.id === epic.id));
  if (block) return decision(block.reason, { epic: epic.id, ...block, ...(options.dryRun && planPreview({ tickets }, [])) });
  const { plan, dispatches, started, preview } = await beginPlan(c, store, runtime, tracker, instances, threads, options, skip, { epic: { id: epic.id, title: epic.title, restrictedCount }, tickets }, currentConfig, decide);
  if (preview) return decision('would-dispatch', { kind: 'epic', epic: epic.id, tickets, ...preview, dispatches, message: `Epic ${epic.title} would start with ${plural(tickets.length, 'ticket')}.` });
  return decision('plan-started', { epic: epic.id, planId: plan.id, plan: store.plan(plan.id), dispatches, message: `Epic ${epic.title} started: ${started} of ${plural(tickets.length, 'ticket')} running now, the rest as they unblock.` });
}
// One reading of a plan's tickets: its Epic's members and what they wait for, then every other ticket it lists.
// While the feed is synchronized it reads the live projection; final dispatch validation re-reads fresh before any launch.
type PlanReading = { epic?: Awaited<ReturnType<typeof epicTree>>; epicError?: string; tickets: Map<string, Pick<PlanTicket, 'status' | 'difficulty' | 'hold' | 'done' | 'launchBlock' | 'runnable'> | { note: string }> };
async function readPlan(c: Config, tracker: Tracker, plan: Plan, cached: boolean): Promise<PlanReading> {
  const reading: PlanReading = { tickets: new Map() };
  if (plan.epic) try { reading.epic = await backgroundRead(() => epicTree(c, tracker, plan.epic!.id, cached)); } catch (error) {
    if (readContext()?.controller.signal.aborted) throw error;
    reading.epicError = safeError(error);
    log('epic-read-failed', { planId: plan.id, message: reading.epicError });
  }
  const refreshed = new Set(reading.epic?.tickets.map(ticket => ticket.id)), reader = taskReader(c, tracker, { cached }), limit = readLimiter();
  await readAll(planTickets(plan).filter(t => !refreshed.has(t.id)).map(t => limit(async () => {
    try { const { status, difficulty, hold, done, launchBlock, runnable } = await backgroundRead(async () => reader.node(await reader.task(t.id))); reading.tickets.set(t.id, { status, difficulty, hold, done, launchBlock, runnable }); }
    catch (error) { reading.tickets.set(t.id, { note: safeError(error) }); }
  })));
  return reading;
}
// Both provider lanes advance the same plans. While the feed is synchronized they share one reading per plan until a
// Kanvil change, a reconnect or a project configuration change, so a pass woken by T3 or the Store reads nothing.
// A failed reading is not kept.
const planReadings = new WeakMap<Tracker, Map<string, { key: string; pending: Promise<PlanReading> }>>();
function sharedPlanReading(c: Config, tracker: Tracker, plan: Plan) {
  if (!tracker.synchronized) return readPlan(c, tracker, plan, false);
  const readings = planReadings.get(tracker) ?? new Map<string, { key: string; pending: Promise<PlanReading> }>(), key = `${tracker.readingKey}:${JSON.stringify(c.projects)}`;
  planReadings.set(tracker, readings);
  let entry = readings.get(plan.id);
  if (entry?.key !== key) {
    const pending = new ReadContext().run(() => readPlan(c, tracker, plan, true));
    const current = entry = { key, pending };
    readings.set(plan.id, current);
    const drop = () => { if (readings.get(plan.id) === current) readings.delete(plan.id); };
    void pending.then(reading => { if (reading.epicError || [...reading.tickets.values()].some(ticket => 'note' in ticket)) drop(); }, drop);
  }
  const pending = entry.pending;
  return readPhase('plan.read', signal => waitFor(pending, signal));
}
// Members may have joined or left since the last pass. Returns the tickets the reading refreshed, or nothing when it failed.
function applyEpicReading(store: Store, plan: Plan, reading: PlanReading) {
  const epic = plan.epic!, withoutError = (ticket: PlanTicket) => ticket.note === epic.error ? { ...ticket, note: undefined } : ticket;
  if (!reading.epic) { epic.error = reading.epicError; return; }
  const { tickets, restrictedCount, memberIds } = reading.epic;
  const fresh = new Map(tickets.map(ticket => [ticket.id, ticket])), listed = new Set(plan.tickets.map(ticket => ticket.id));
  const ran = new Set(store.jobSummaries().filter(job => job.state !== 'dismissed' && (job.state !== 'complete' || job.createdAt >= plan.createdAt)).map(job => job.taskId));
  plan.tickets = [
    ...plan.tickets.flatMap(ticket => {
      const next = fresh.get(ticket.id);
      return next ? [withoutError({ ...structuredClone(next), note: ticket.note })] : memberIds.has(ticket.id) || ran.has(ticket.id) ? [withoutError(ticket)] : [];
    }),
    ...tickets.filter(ticket => !listed.has(ticket.id)).map(ticket => structuredClone(ticket)),
  ];
  epic.restrictedCount = restrictedCount; delete epic.error;
  return new Set(fresh.keys());
}
// Runs with the Up next inventory rather than on every status write. A failed read keeps the last list.
async function refreshEpics(c: Config, store: Store, tracker: Tracker) {
  try {
    const rows = await backgroundRead(async () => {
      const limit = readLimiter(), epics = (await epicCatalog(tracker)).filter(epic => !epic.archived);
      return readAll(epics.map(epic => limit(async () => {
        const { tickets, restrictedCount } = await epicTree(c, tracker, epic.id, true);
        return { id: epic.id, title: epic.title, restrictedCount, tickets };
      })));
    });
    store.set('epics', JSON.stringify(rows.filter(row => row.tickets.length || row.restrictedCount)));
    store.set('epicsError', '');
  } catch (error) {
    if (readContext()?.controller.signal.aborted) throw error;
    const message = safeError(error);
    log('epics-read-failed', { message });
    store.set('epicsError', JSON.stringify({ at: new Date().toISOString(), message, problems: [{ title: "Couldn't read Kanvil Epics", cause: message, subjects: [], raw: [] }] }));
  }
  // Descriptions and discussion can change while queue membership stays identical.
  store.set('epicDetailsRevision', String(Number(store.get('epicDetailsRevision') ?? 0) + 1));
}
// The stored reading, judged against the current configuration and plans so a start and its status cannot disagree.
function epicRows(c: Config, store: Store) {
  const rows = JSON.parse(store.get('epics') || '[]') as { id: string; title: string; restrictedCount: number; tickets: PlanTicket[] }[], active = activeEpicPlans(store);
  return rows.map(row => {
    const tickets = row.tickets.map(ticket => ({ ...ticket, runnable: c.projects.some(project => project.trackerProjectId === ticket.projectId) }));
    const plan = active.find(plan => plan.epic!.id === row.id);
    return { ...row, tickets, planId: plan?.id ?? null, startBlock: epicStartBlock(c, { title: row.title, archived: false }, tickets, row.restrictedCount, !!plan) };
  });
}

// Advance every active chain: refresh ticket states, finish chains whose tickets are all done, start what can start within the run limits.
export async function runPlans(c: Config, store: Store, runtime: Runtime, tracker: Tracker, instances: Map<string, string>, threads: readonly RuntimeRun[], only?: string, providerDriver?: string, currentConfig?: () => Config, decide = store.decisionRecorder({ workKind: 'chains', providerDriver })): Promise<Decision[]> {
  const results: Decision[] = [], active = store.plans('active');
  if (!only) for (const id of planReadings.get(tracker)?.keys() ?? []) if (!active.some(p => p.id === id)) planReadings.get(tracker)!.delete(id);
  for (const original of active.filter(p => !only || p.id === only)) {
    await backgroundCheckpoint();
    const plan = store.plan(original.id)!;
    if (plan.state !== 'active') continue;
    // The owner can change the plan's overrides or dismissed tickets while this pass waits on reads and launches. Each
    // launch and each save takes them from the stored plan first, so the pass never uses or writes back stale ones.
    const stored = () => { const now = store.plan(plan.id); if (now) { plan.overrideLimits = now.overrideLimits; plan.dismissed = now.dismissed; } return now; };
    const reading = await sharedPlanReading(c, tracker, plan);
    const earlierWork = new Map(planTickets(plan).filter(t => t.launchBlock?.conflict === 'artifacts').map(t => [t.id, t.launchBlock]));
    const refreshed = plan.epic ? applyEpicReading(store, plan, reading) : undefined;
    const all = planTickets(plan);
    if (stored()?.state !== 'active') continue;
    const dismissed = new Set(plan.dismissed);
    for (const t of all) {
      if (!refreshed?.has(t.id) && reading.tickets.has(t.id)) Object.assign(t, reading.tickets.get(t.id));
      t.launchBlock ??= earlierWork.get(t.id);
      if (t.done || dismissed.has(t.id)) t.note = undefined;
    }
    // An Epic also waits for a good read of its members and for any tickets hidden from the factory.
    if (all.every(t => t.done || dismissed.has(t.id)) && !plan.epic?.error && !plan.epic?.restrictedCount) { plan.state = 'done'; plan.finishedAt = new Date().toISOString(); store.savePlan(plan); continue; }
    results.push(...await dispatchPlan(c, store, runtime, tracker, instances, threads, plan, { stored, continuation: !only, providerDriver, currentConfig, decide }));
    if (stored()?.state !== 'active') continue;
    const latestDismissed = new Set(plan.dismissed);
    if (plan.epic?.error) for (const t of plan.tickets) if (!t.done && !latestDismissed.has(t.id)) t.note = plan.epic.error;
    for (const t of all) if (t.done || latestDismissed.has(t.id)) t.note = undefined;
    store.savePlan(plan);
  }
  return results;
}
// Preview uses the same admission gates as a real plan, with occupancy held only in memory.
async function dispatchPlan(c: Config, store: Store, runtime: Runtime, tracker: Tracker, instances: Map<string, string>, threads: readonly RuntimeRun[], plan: Plan, {
  dryRun = false, stored = () => plan, continuation = false, providerDriver, currentConfig, decide,
}: { dryRun?: boolean; stored?: () => Plan | undefined; continuation?: boolean; providerDriver?: string; currentConfig?: () => Config; decide?: ReturnType<Store['decisionRecorder']> }) {
  const results: Decision[] = [];
  const pending: Promise<void>[] = [], planned = new Map<string, number>();
  const jobs = store.jobSummaries();
  const preview = dryRun ? { epic: !!plan.epic, jobs: [] as Parameters<typeof fullLabel>[1] } : undefined;
  const candidates = dispatchModels(c, instances, plan);
  for (const t of chainReady(plan, jobs)) {
    if (preview) readContext()?.check();
    if (stored()?.state !== 'active') break;
    if (plan.dismissed?.includes(t.id)) continue;
    if (t.launchBlock && !t.launchBlock.conflict) { t.note = t.launchBlock.reason; continue; }
    if (!c.queue.enabled) { t.note = 'Queued runs are held'; continue; }
    if (providerDriver && plan.provider && providerDriver !== plan.provider) continue;
    if (!t.runnable) { t.note = 'Its project is not included in the factory'; continue; }
    const compatible = plan.model === 'auto' ? candidates.filter(model => acceptsDifficulty(model, t as Candidate)) : candidates;
    const models = providerDriver ? compatible.filter(model => instances.get(model.model.instanceId) === providerDriver) : compatible;
    if (!models.length && compatible.length) continue;
    const presets = plan.queued ? models : models.slice(0, 1);
    if (!presets.length) {
      t.note = t.difficulty ? (plan.model === 'auto' ? 'No automatic model accepts this difficulty' : 'The chosen model is no longer configured') : 'Ticket needs a native difficulty before dispatch'; continue;
    }
    const busy = busyProviders(jobs, threads, instances, c.monitoringTimeoutMinutes, c.concurrency, planned, { manual: true, overrideLimits: plan.overrideLimits });
    const available = presets.filter(preset => !busy.has(instances.get(preset.model.instanceId) ?? 'claudeAgent'));
    if (!available.length) {
      const driver = instances.get(presets[0].model.instanceId) ?? 'claudeAgent';
      t.note = `Waiting for a free ${providerDisplayName(driver)} slot`;
      continue;
    }
    if (store.isLocked(`ticket:${t.id}`)) continue;
    for (const driver of new Set(available.map(preset => instances.get(preset.model.instanceId) ?? 'claudeAgent'))) planned.set(driver, (planned.get(driver) ?? 0) + 1);
    const attempt = () => store.exclusive([`ticket:${t.id}`], async () => {
      try {
        for (const preset of available) {
          if (stored()?.state !== 'active' || plan.dismissed?.includes(t.id)) break;
          const result = await dispatchOne(c, store, { manual: true, continuation, dryRun, agent: plan.agent, ticket: t.key, model: preset.id, provider: plan.provider, overrideLimits: plan.overrideLimits }, undefined, { runtime, tracker, currentConfig, decide }, dryRun ? undefined : plan.id, preview);
          results.push(preview ? dispatchPreview(result, t.key) : result);
          if (preview && result.reason === 'would-dispatch') break;
          const skipped = result.skipped as Skipped[] | undefined;
          const refusal = skipped?.find(s => s.id === t.id && !s.blockedBy?.length);
          t.launchBlock = refusal && { reason: refusal.reason, conflict: refusal.conflict, evidence: refusal.evidence };
          t.note = result.reason === 'dispatched' ? undefined : String(skipped?.[0]?.reason ?? result.message ?? result.reason);
          if (plan.queued && result.reason === 'dispatched' && stored()?.state === 'active') { plan.state = 'done'; plan.finishedAt = new Date().toISOString(); store.savePlan(plan); }
          if (!limitHold(result.reason) && !['quota-exhausted', 'codex-quota-exhausted'].includes(result.reason)) break;
        }
      } catch (error) { t.note = safeError(error); results.push({ reason: 'error', at: new Date().toISOString(), ticket: t.key, message: t.note }); }
    });
    if (preview) await attempt();
    else pending.push(independentOperation(attempt));
  }
  await readAll(pending);
  return results;
}
// The limits an active plan overrides, changed after it started. Every later launch of the plan reads them.
export function setPlanOverrides(store: Store, id: string, overrideLimits: OverrideLimits = []) {
  const plan = store.plan(id);
  if (!plan || plan.state !== 'active') throw new Error('That chain is not active');
  plan.overrideLimits = [...skips({ manual: true, overrideLimits })]; store.savePlan(plan);
  return { ok: true, planId: id, overrideLimits: plan.overrideLimits };
}
// The order active plans get free slots in. IDs that are no longer active are dropped and active plans left out keep
// their place after the named ones, so an order sent just as a plan finishes or starts still applies.
export function orderPlans(store: Store, ids: string[]) {
  const active = store.plans('active').map(plan => plan.id), named = [...new Set(ids)].filter(id => active.includes(id));
  const order = [...named, ...active.filter(id => !named.includes(id))];
  store.set('planOrder', JSON.stringify(order));
  return { ok: true, order };
}
export function cancelPlan(store: Store, id: string) {
  const plan = store.plan(id);
  if (!plan || plan.state !== 'active') throw new Error('That chain is not active');
  plan.state = 'cancelled'; plan.finishedAt = new Date().toISOString(); store.savePlan(plan);
  return { ok: true, planId: id };
}
// Dismiss one unfinished ticket from an active plan so the plan skips it and stops waiting on it. Kanvil is unchanged.
export function dismissPlanTicket(store: Store, id: string, taskId: string) {
  const plan = store.plan(id);
  if (!plan || plan.state !== 'active') throw new Error('That plan is not active');
  const all = planTickets(plan), ticket = all.find(t => t.id === taskId);
  if (!ticket) throw new Error('That ticket is not in this plan');
  if (ticket.done) return { ok: true, planId: id, taskId, dismissed: plan.dismissed ?? [], state: plan.state };
  if (store.activeJobs().some(job => job.taskId === taskId)) throw new Error(`${ticket.key} has an open factory run; stop or settle it first`);
  const dismissed = [...new Set([...(plan.dismissed ?? []), taskId])];
  plan.dismissed = dismissed;
  ticket.note = undefined;
  if (plan.queued && plan.target?.id === taskId) {
    plan.state = 'cancelled'; plan.finishedAt = new Date().toISOString();
  } else if (all.every(t => t.done || dismissed.includes(t.id)) && !plan.epic?.error && !plan.epic?.restrictedCount) {
    plan.state = 'done'; plan.finishedAt = new Date().toISOString();
  }
  store.savePlan(plan);
  return { ok: true, planId: id, taskId, dismissed, state: plan.state };
}

// What the factory would start next, in order, and which automatic model would take each ticket.
// A blocked ticket whose blockers are all queued ahead of it or already running joins the queue behind them.
export function upNext(c: Config, store: Store, queue: Pick<Queue, 'ready' | 'skipped'>) {
  const activeJobs = store.activeJobs();
  const owned = new Set(activeJobs.map(job => job.taskId));
  const order: (Candidate & { after?: string[] })[] = queueOrder(queue.ready.filter(ticket => !owned.has(ticket.id)), store.get('lastProject'), c.projects.filter(p => p.enabled).map(p => p.trackerProjectId));
  const placed = new Map(order.map(t => [t.id, t.key]));
  for (const j of activeJobs) if (j.taskId) placed.set(j.taskId, j.ticketKey ?? j.taskId);
  const blocked = queue.skipped.filter((s): s is Skipped & { ticket: Candidate; blockedBy: string[] } => !!s.ticket && !!s.blockedBy?.length);
  const projected = new Set<string>();
  for (let round = blocked.filter(s => !placed.has(s.ticket.id) && s.blockedBy.every(id => placed.has(id))); round.length; round = blocked.filter(s => !placed.has(s.ticket.id) && s.blockedBy.every(id => placed.has(id)))) {
    for (const s of round.toSorted((a, b) => compareTicketPriority(a.ticket, b.ticket) || a.ticket.createdAt.localeCompare(b.ticket.createdAt))) {
      order.push({ ...s.ticket, after: s.blockedBy.map(id => placed.get(id)!) });
      placed.set(s.ticket.id, s.ticket.key); projected.add(s.ticket.id);
    }
  }
  const result = {
    at: new Date().toISOString(),
    tickets: order.map(t => {
      const preset = c.models.find(m => m.automatic && acceptsDifficulty(m, t));
      return { id: t.id, key: t.key, title: t.title ?? '', projectId: t.projectId, createdAt: t.createdAt, difficulty: t.difficulty, automationReady: t.automationReady, priority: t.priority, labels: (t.labels ?? []).map(l => l.name), labelRank: t.labelRank, after: t.after ?? [], model: preset?.name ?? null, modelId: preset?.id ?? null };
    }),
    held: queue.skipped.filter(s => !s.id || !projected.has(s.id) && !owned.has(s.id)).map(s => ({ key: s.key, reason: s.reason, ...(s.conflict ? { conflict: s.conflict, evidence: s.evidence } : {}), ...(s.ticket ? { projectId: s.ticket.projectId, title: s.ticket.title, priority: s.ticket.priority, difficulty: s.ticket.difficulty, automationReady: s.ticket.automationReady, labels: (s.ticket.labels ?? []).map(l => l.name) } : {}) })),
  };
  const previous = JSON.parse(store.get('upNext') ?? 'null');
  return previous && JSON.stringify(previous.tickets) === JSON.stringify(result.tickets) && JSON.stringify(previous.held) === JSON.stringify(result.held) ? { ...result, at: previous.at } : result;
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
    ...SUPPORTED_PROVIDERS.filter(p => !present.has(p.driver)).map((p): ProviderStream => ({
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
    const providerConstraint = () => {
      const busy = busyProviders(store.activeJobs(), threads, instances, c.monitoringTimeoutMinutes, c.concurrency);
      return c.concurrency[providerKey(stream.driver)] === 0 ? 'provider-disabled' : busy.has(stream.driver) ? 'provider-running' : !c.enabled ? 'disabled' : undefined;
    };
    let constraint = providerConstraint();
    let activity = shellError;
    if (!constraint && presets.some(preset => preset.automatic)) {
      try { if (!shellError && idleBlocked(c, await personalActivity(runtime, threads, store.jobs(), store, c.monitoringTimeoutMinutes, stream.driver, instances))) activity = 'waiting-for-idle'; }
      catch (error) { activity = safeError(error); }
    }
    constraint = providerConstraint();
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
      const reason = 'error' in result ? safeError(result.error) : !result.quota!.hasAllowance ? 'quota-exhausted' : !result.quota!.allowed ? 'quota-budget' : constraint ?? (!preset.automatic ? 'no-eligible-model' : activity ?? 'ready');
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

// One row per watched repository: the release reviewed through, the newest release seen, and whether a review runs or is due.
export function upstreamRows(c: Config, store: Store) {
  const jobs = store.jobSummaries('upstream');
  return c.projects.flatMap(p => p.upstreams.map(u => {
    const { reviewing, reviewed, latest, candidate, due } = releaseState(p, u, store, jobs), checked = Number(store.get(`upstreamCheckedAt:${u.repo}`) ?? 0);
    // A verified candidate is what Review now starts, even when a newer release sits behind the watermark.
    return { project: p.name, name: u.name, repo: u.repo, prereleases: u.prereleases, reviewed, latest: candidate?.candidate ?? latest, checkedAt: checked ? new Date(checked).toISOString() : null,
      checkError: store.get(`upstreamCheckError:${u.repo}`) || null, reviewing, pending: due };
  }));
}

// One row per project and watched workflow: the newest finished run, the run being followed, the last repair and its cooldown.
export function repairRows(c: Config, store: Store, now = Date.now()) {
  const jobs = store.jobSummaries('repair');
  return c.projects.flatMap(p => p.repairWorkflows.map(workflow => {
    const { watch, active, last, cooldownEndsAt, due, hold } = repairState(c, p, workflow, store, jobs, now);
    return { project: p.name, projectId: p.trackerProjectId, repo: p.githubRepo, branch: p.baseBranch, workflow, finished: watch.finished ?? null, following: watch.following ?? null,
      checkedAt: watch.checkedAt ? new Date(watch.checkedAt).toISOString() : null, checkError: watch.error ?? null, repairing: active, pending: due, hold,
      lastRepair: last ? { jobId: last.id, state: last.state, runId: last.repair!.runId, endedAt: last.completedAt ?? last.dismissedAt, repaired: last.repair!.repaired ?? [], unrepaired: last.repair!.unrepaired ?? [] } : null,
      cooldownEndsAt: cooldownEndsAt > now ? new Date(cooldownEndsAt).toISOString() : null };
  }));
}

// The lane publishes each inbox's queue from the live projections; rows follow the current config.
export function triageRows(c: Config, store: Store, now = Date.now()) {
  const rows = JSON.parse(store.get('triageStreams') || '[]') as TriageRow[];
  return inboxes(c).map(({ project, inbox }) => {
    const row: TriageRow = rows.find(row => row.inboxId === inbox.trackerProjectId && row.projectId === project.trackerProjectId)
      ?? { project: project.name, projectId: project.trackerProjectId, inboxId: inbox.trackerProjectId, label: inbox.label, synchronized: false, untriaged: null, failed: null, running: null, oldestUntriagedAt: null, promoted: null, queued: null, blocked: null, needsOwner: null, limit: null };
    // The limit is the current config's, so an edit shows before the next pass.
    return { ...row, limit: inbox.maxPromotionsPerDay ?? null, oldestAgeSeconds: row.oldestUntriagedAt ? Math.max(0, Math.round((now - Date.parse(row.oldestUntriagedAt)) / 1000)) : null };
  });
}
/** How many triage results the status read and the Triage page carry. */
export const TRIAGE_RESULTS = 30;
// Recent triage results, each promoted one with its ticket as the triage lane last read it and why it cannot start now.
// `listed` keeps a promoted ticket on the page's ticket list until a run launches, a queued run or chain takes it, or it leaves the ready statuses.
export function triageResults(c: Config, store: Store) {
  const promoted = JSON.parse(store.get('triagePromoted') || '{}') as Record<number, { taskId: string; projectId: string; status: string }>;
  const started = startedTickets(store);
  return store.events(TRIAGE_RESULTS, undefined, 'triage').map(event => {
    const t = promoted[event.id];
    if (!t) return event;
    const project = c.projects.find(p => p.trackerProjectId === t.projectId), ready = !project || project.readyStatuses.includes(t.status);
    const unavailable = projectUnavailable(project) ?? (ready ? null : `Ticket is ${t.status}; it must be in ${project!.readyStatuses.join(' or ')}`);
    const listed = event.data.outcome === 'promoted' && ready && !started(t.taskId);
    return { ...event, promotedTicket: { ...t, unavailable, listed } };
  });
}
const iso = (ms: string | null) => (ms && Number(ms) ? new Date(Number(ms)).toISOString() : null);
// Factory status, read from the Store on demand by the web page, factory_status and `t3-factory status`.
// Only the requested fields are built. Sections that use the same job subset share a read.
export function readStatus<K extends keyof ReturnType<typeof statusFields>>(c: Config, store: Store, fields?: readonly K[]) {
  const jobs = new Map<Parameters<Store['jobSummaries']>[0], ReturnType<Store['jobSummaries']>>();
  const shared: Store = Object.create(store, { jobSummaries: { value: (filter: Parameters<Store['jobSummaries']>[0]) => {
    if (!jobs.has(filter)) jobs.set(filter, store.jobSummaries(filter));
    return jobs.get(filter);
  } } });
  const builders = statusFields(c, shared);
  return Object.fromEntries((fields ?? Object.keys(builders) as K[]).map(key => [key, builders[key]()])) as { [P in K]: ReturnType<ReturnType<typeof statusFields>[P]> };
}
type StatusSnapshot = ReturnType<typeof readStatus>;
const STATUS_PLAN_AGE = 86_400_000;
export function readCachedStatus(c: Config, store: Store, previous?: { status: StatusSnapshot; revisions: Record<string, number>; expiresAt: number }) {
  const revisions = store.statusRevisions();
  const fields = previous ? (Object.keys(previous.status) as (keyof StatusSnapshot)[]).filter(key => revisions[key] !== previous.revisions[key]) : [];
  if (previous && previous.expiresAt <= Date.now()) {
    if (!fields.includes('plans')) fields.push('plans');
    if (!fields.includes('repairs')) fields.push('repairs');
  }
  const metadataOnly = previous && !fields.includes('sessionTickets') && revisions.sessionMeta !== previous.revisions.sessionMeta;
  if (previous && !fields.length && !metadataOnly) return previous;
  const status = previous ? { ...previous.status, ...readStatus(c, store, [...fields, 'at']) } : readStatus(c, store);
  if (metadataOnly) status.sessionTickets = { ...status.sessionTickets, ...sessionTicketMetadata(store) };
  const expiresAt = Math.min(
    ...status.plans.filter(plan => plan.state !== 'active').map(plan => Date.parse(plan.finishedAt ?? plan.createdAt) + STATUS_PLAN_AGE),
    ...status.repairs.flatMap(repair => repair.cooldownEndsAt ? [Date.parse(repair.cooldownEndsAt)] : []),
    Infinity,
  );
  return { status, revisions, expiresAt };
}
function statusFields(c: Config, store: Store) {
  return {
    journal: () => store.events(80),
    cleanupRevision: () => store.statusRevisions().cleanupRevision ?? 0,
    ticketKeyRevision: () => store.get('ticketKeyRevision') ?? undefined,
    work: () => JSON.parse(store.get('serviceWork') ?? 'null'),
    triageEnabled: () => !!c.triage?.enabled, triageStreams: () => triageRows(c, store), triageDecision: () => JSON.parse(store.get('triageDecision') ?? 'null'), triageResults: () => triageResults(c, store), triageReports: () => JSON.parse(store.get('triageReports') || '[]'),
    enabled: () => c.enabled, upstreamEnabled: () => !!c.upstream?.enabled, concurrency: () => c.concurrency, at: () => new Date().toISOString(), upstreams: () => upstreamRows(c, store),
    repairEnabled: () => !!c.repair.enabled, repairs: () => repairRows(c, store), models: () => c.models, streams: () => JSON.parse(store.get('streams') ?? '[]'), decision: () => store.currentDecision(),
    discovery: () => c.projects.map(p => ({ projectId: p.trackerProjectId, lastAt: iso(store.get(`discoveryLast:${p.trackerProjectId}`)), nextAt: iso(store.get(`discoveryAfter:${p.trackerProjectId}`)) })),
    upNext: () => JSON.parse(store.get('upNext') ?? 'null'),
    plans: () => store.plans(new Date(Date.now() - STATUS_PLAN_AGE).toISOString()),
    epicDetailsRevision: () => Number(store.get('epicDetailsRevision') ?? 0),
    epics: () => epicRows(c, store), epicsError: () => JSON.parse(store.get('epicsError') || 'null'),
    sessionTickets: () => sessionTicketStatus(c, store),
    // Live runs and the last 30 completed ones; dismissed runs and older history stay in the Runs page.
    jobs: () => [...store.activeJobs(), ...store.finishedJobs(30)].map(job => ({ ...job, label: jobLabel(job) })),
    recent: () => store.recentJobs().map(job => ({ ...job, label: jobLabel(job) })),
  };
}
