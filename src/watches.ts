import { z } from 'zod';
import type { CompletionReport } from './completion.ts';
import type { Project, Config } from './config.ts';
import type { RuntimeRun } from './runtime.ts';
import { stableRequestId } from './tracker.ts';
import { gh, pullRequestRef, type GitHub } from './github-client.ts';
import { safeError, log } from './log.ts';
import { backgroundRead, readAll, backgroundCheckpoint } from './read-context.ts';
import type { Job, Store } from './store.ts';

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
    .catch((error: any) => { throw new Error(`GitHub could not compare ${repo} releases with ${watermark}: ${safeError(String(error?.stderr ?? '').trim() || error)}`); });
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
export function releaseState(project: Project, watched: Watched, store: Store, jobs: Job[]) {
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
export async function reviewedCandidate(job: Job, report: CompletionReport): Promise<string | undefined> {
  const u = job.upstream!, range = report.range ?? u;
  if (range.base !== u.base) throw new Error(`Upstream review reported ${range.base}..${range.candidate}, which does not start at the watermark ${u.base}`);
  if (!report.range && u.candidateCommit) return u.candidate;
  const [compared] = await compareReleases(u.repo, range.base, [range.candidate]);
  if (compared.relation === 'forward') return range.candidate;
  log('upstream-range-not-forward', { jobId: job.id, repo: u.repo, base: range.base, candidate: range.candidate, relation: compared.relation });
  return undefined;
}

// Native PR watches report check changes, but a name that passed on a draft can pass again
// without a native wake. Re-read on a changed watch and on the maintenance pass if T3 missed it.
function terminalRuns(pr: Awaited<ReturnType<GitHub['prGates']>>, head: string, since: number) {
  const runs = new Set<string>();
  // GitHub timestamps have second precision. A gate can finish as the waiting turn starts.
  const earliest = Math.floor(since / 1000) * 1000;
  for (const check of pr.checks) {
    if ('state' in check) {
      if (check.isRequired && check.state !== 'SUCCESS') return [];
      continue;
    }
    if (!check.isRequired && check.name !== 'CI Gate') continue;
    if (check.status !== 'COMPLETED' || check.conclusion !== 'SUCCESS' || check.checkSuite.status !== 'COMPLETED') return [];
    const run = check.checkSuite.workflowRun;
    if (run && Date.parse(run.createdAt) >= pr.ready && Date.parse(check.completedAt ?? '') >= earliest) {
      runs.add(JSON.stringify([head, run.id, run.runAttempt]));
    }
  }
  return [...runs].sort();
}

export async function pendingGateWake(store: Store, github: GitHub, job: Job, thread: RuntimeRun) {
  for (const link of thread.pullRequests) {
    if (!link.watching || link.source === 'stack-dismissed' || !link.headSha) continue;
    const head = link.headSha, ref = pullRequestRef(link.url);
    if (!ref) continue;
    const key = `prGate:${job.id}:${ref.repo}#${ref.number}`;
    const saved: { revision?: string; nextRead?: number; delivered?: string[] } = JSON.parse(store.get(key) ?? '{}');
    if (saved.revision === link.checkRevision && Date.now() < (saved.nextRead ?? 0)) continue;
    const state = { revision: link.checkRevision, nextRead: Date.now() + 60_000, delivered: saved.delivered ?? [] };
    store.set(key, JSON.stringify(state));
    const pr = await backgroundRead(() => github.prGates(ref.repo, Number(ref.number), head));
    const runs = terminalRuns(pr, head, Date.parse(thread.latestTurnStartedAt ?? job.createdAt));
    const news = runs.filter(run => !state.delivered.includes(run));
    if (!news.length) continue;
    return {
      request: stableRequestId(JSON.stringify([key, news])),
      text: `Automated Forge CI notice for ${ref.repo}#${ref.number} at ${link.headSha}. A ready workflow gate passed. Resume this job and refresh all checks and merge gates. This is not approval or permission to bypass a hold.`,
      delivered: () => store.set(key, JSON.stringify({ ...state, delivered: runs })),
    };
  }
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
export function repairState(c: Config, project: Project, workflow: string, store: Store, jobs: RepairJobs, now = Date.now()) {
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
