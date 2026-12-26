import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { STATE_TEXT } from './store-schema.ts';
import { jobKinds } from './store-types.ts';
import { boundedTicketKeyPattern, githubRepoPattern, span } from '../web/lib/format.js';
import type { Config } from './config.ts';
import { jobPhases } from './control.ts';
import type { GitHub } from './github-client.ts';
import { writeAtomic } from './operations.ts';
import type { Runtime } from './runtime.ts';
import { log, safeError } from './log.ts';
import { jobLabel, type Job, type Store } from './store.ts';
import { collectHosted, collectTimeline, type Interval, type LocalInterval } from './timeline.ts';
import { stableRequestId, type Tracker } from './tracker.ts';

// Wall-clock priority: a slice of time where intervals overlap goes to the first bucket here. `dispatch` and `idle` take what nothing covers.
const buckets = ['local-test', 'local-build', 'git', 'github-cli', 'command', 'tool', ...[...jobPhases, 'unmarked'].map(phase => `agent:${phase}`),
  'awaiting-human', 'hosted-ci', 'hosted-ci-queue', 'merge-queue', 'hosted-review', 'dispatch', 'idle'];
const NAMES: Record<string, string> = {
  'local-test': 'Local tests', 'local-build': 'Local builds', git: 'Git', 'github-cli': 'GitHub CLI', command: 'Other commands', tool: 'Tools',
  'awaiting-human': 'Awaiting human', 'hosted-ci': 'Hosted CI', 'hosted-ci-queue': 'Hosted CI queue', 'merge-queue': 'Merge queue', 'hosted-review': 'Hosted review', dispatch: 'Dispatch', idle: 'Idle',
};
// An agent phase the table does not know ranks after the known ones and before the waits.
const rank = (bucket: string) => {
  const at = buckets.indexOf(bucket);
  return at < 0 ? buckets.indexOf('awaiting-human') - 0.5 : at;
};
const bucketOf = (interval: Interval) => interval.kind === 'agent' ? `agent:${interval.phase}` : interval.kind;
const FAILED = /^(failure|timed_out|startup_failure)$/i;

// Timing files can also contain collector diagnostics and runner intervals. Only project
// known fields, including inside the optional activity breakdown, into MCP responses.
const bucketName = z.enum(buckets);
const bucketRow = z.object({ bucket: bucketName, ms: z.number().nonnegative() });
const wallClockRows = z.array(bucketRow);
const testCounts = z.object({ runs: z.number(), failures: z.number() });
const activitySummary = z.object({
  totals: z.array(bucketRow.extend({ count: z.number() })),
  ci: z.array(testCounts.extend({ check: z.string() })),
  reviews: z.array(z.object({ reviewer: z.string(), rounds: z.number(), completed: z.number(), timedOut: z.number(), rateLimited: z.number() })),
  localTests: testCounts, humanRequests: z.number(),
  runner: z.object({ lockWaitMs: z.number(), buildMs: z.number(), simulatorMs: z.number() }).optional(),
});

export interface TimeReport {
  jobId: string; createdAt: string; completedAt: string; elapsedMs: number;
  /** Buckets that do not overlap, in priority order; they sum to `elapsedMs`. */
  wallClock: z.infer<typeof wallClockRows>;
  /** Overlapping totals: each interval counts in full toward its own bucket. */
  activity: z.infer<typeof activitySummary>;
  /** Sources a collector could not read. The report covers the rest. */
  errors: string[];
}

/** Where a run's time went, from its collected intervals. Pure: the same job and intervals give the same report. */
export function buildTimeReport(job: Pick<Job, 'id' | 'createdAt' | 'completedAt'>, intervals: Interval[], errors: string[] = []): TimeReport {
  if (!job.completedAt) throw new Error('A time report needs a completed run');
  const from = Date.parse(job.createdAt), to = Math.max(from, Date.parse(job.completedAt));
  const spans = intervals.map(interval => ({ interval, bucket: bucketOf(interval), start: Math.max(from, Date.parse(interval.start)), end: Math.min(to, Date.parse(interval.end)) }))
    .filter(entry => entry.end > entry.start);
  // One counter per bucket, including simultaneous commands of the same kind. Only
  // the fixed priority table is searched between edges, never the list of intervals.
  const order = buckets, waits = order.indexOf('awaiting-human');
  const active = new Map<string, number>(), unknown = new Map<string, number>();
  const edges = spans.flatMap(({ bucket, start, end }) => [{ at: start, bucket, delta: 1 }, { at: end, bucket, delta: -1 }]);
  const wall = new Map<string, number>();
  let cursor = from, gap = 'dispatch';
  const credit = (until: number) => {
    if (until <= cursor) return;
    const priority = order.findIndex(bucket => active.has(bucket));
    const bucket = unknown.size && (priority < 0 || priority >= waits) ? unknown.keys().next().value! : order[priority] ?? gap;
    wall.set(bucket, (wall.get(bucket) ?? 0) + until - cursor);
    cursor = until;
  };
  for (const { at, bucket, delta } of edges.sort((a, b) => a.at - b.at)) {
    credit(at);
    if (bucket.startsWith('agent:')) gap = 'idle';
    const counts = order.includes(bucket) ? active : unknown;
    const count = (counts.get(bucket) ?? 0) + delta;
    if (count) counts.set(bucket, count); else counts.delete(bucket);
  }
  credit(to);
  const totals = new Map<string, { ms: number; count: number }>(), ci = new Map<string, { runs: number; failures: number }>();
  const reviews = new Map<string, { rounds: number; completed: number; timedOut: number; rateLimited: number }>();
  const localTests = { runs: 0, failures: 0 };
  let runner: TimeReport['activity']['runner'];
  let humanRequests = 0;
  for (const { interval, bucket, start, end } of spans) {
    if ('runnerPhase' in interval && interval.runnerPhase) {
      runner ??= { lockWaitMs: 0, buildMs: 0, simulatorMs: 0 };
      runner[interval.runnerPhase] += end - start;
      continue;
    }
    const total = totals.get(bucket) ?? { ms: 0, count: 0 };
    totals.set(bucket, { ms: total.ms + end - start, count: total.count + 1 });
    if (interval.kind === 'hosted-ci') {
      const check = ci.get(interval.label) ?? { runs: 0, failures: 0 };
      ci.set(interval.label, { runs: check.runs + 1, failures: check.failures + Number(FAILED.test(interval.conclusion ?? '')) });
    } else if (interval.kind === 'hosted-review') {
      const review = reviews.get(interval.label) ?? { rounds: 0, completed: 0, timedOut: 0, rateLimited: 0 };
      review.rounds++;
      if (interval.outcome === 'completed') review.completed++; else if (interval.outcome === 'timed-out') review.timedOut++; else if (interval.outcome === 'rate-limited') review.rateLimited++;
      reviews.set(interval.label, review);
    } else if (interval.kind === 'local-test') {
      localTests.runs++;
      if (interval.exitCode != null && interval.exitCode !== 0) localTests.failures++;
    } else if (interval.kind === 'awaiting-human') humanRequests++;
  }
  const byRank = <T>(map: Map<string, T>) => [...map].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
  const byName = <T>(map: Map<string, T>) => [...map].sort(([a], [b]) => a.localeCompare(b));
  return {
    jobId: job.id, createdAt: job.createdAt, completedAt: job.completedAt, elapsedMs: to - from,
    wallClock: byRank(wall).map(([bucket, ms]) => ({ bucket, ms })),
    activity: {
      totals: byRank(totals).map(([bucket, total]) => ({ bucket, ...total })),
      ci: byName(ci).map(([check, counts]) => ({ check, ...counts })),
      reviews: byName(reviews).map(([reviewer, counts]) => ({ reviewer, ...counts })),
      localTests, humanRequests, ...runner ? { runner } : {},
    },
    errors: [...errors],
  };
}

export const bucketLabel = (bucket: string) => NAMES[bucket] ?? (bucket.startsWith('agent:') ? `Agent: ${bucket.slice(6)}` : bucket);
const duration = (ms: number) => span(ms / 1000);

/** The rows every surface shows: the bucket, its time and its share of the run. */
export function formatTimeReport(report: Pick<TimeReport, 'wallClock' | 'elapsedMs'>) {
  return report.wallClock.map(({ bucket, ms }) => {
    const share = report.elapsedMs ? ms * 100 / report.elapsedMs : 0;
    return { bucket, label: bucketLabel(bucket), ms, duration: duration(ms), share: share > 0 && share < 0.5 ? '<1%' : `${Math.round(share)}%` };
  });
}

/** The Kanvil comment: the formatter's rows as a Markdown table, then the total. */
export function timeReportComment(report: TimeReport) {
  return ['**Time report**', '', '| Bucket | Time | Share |', '| --- | ---: | ---: |',
    ...formatTimeReport(report).map(row => `| ${row.label} | ${row.duration} | ${row.share} |`),
    `| **Total** | **${duration(report.elapsedMs)}** | 100% |`,
    ...report.errors.length ? ['', `Partial: ${report.errors.length} source${report.errors.length === 1 ? '' : 's'} could not be read.`] : []].join('\n');
}

// From the run and its completion, so a retry or rebuild repeats the same comment request instead of posting again.
export const commentRequestId = (job: Pick<Job, 'id' | 'completedAt'>) => stableRequestId(`time-report:${job.id}:${job.completedAt}`);

export type TimingFile = TimeReport & { commentPostedAt?: string; runnerIntervals?: LocalInterval[] };
/** `reports/<id>.timing.json`, beside the completion report. */
export const timingPath = (job: Pick<Job, 'reportPath'>) => job.reportPath.replace(/\.json$/, '') + '.timing.json';
export function readTiming(job: Pick<Job, 'reportPath'>): TimingFile | undefined {
  try { return JSON.parse(readFileSync(timingPath(job), 'utf8')); } catch { return undefined; }
}

const instant = z.iso.datetime({ offset: true });
export const runTimingInput = z.strictObject({
  project: z.union([z.string().regex(/^[\w-]{1,128}$/), z.string().max(256).regex(githubRepoPattern)]).optional().describe('Project ID, ticket prefix or owner/repo'),
  ticket: z.string().regex(boundedTicketKeyPattern).optional(),
  jobId: z.string().regex(/^[\w-]{1,64}$/).optional(),
  kind: z.enum(jobKinds).optional(),
  state: z.enum(['active', 'finished', 'all', ...Object.keys(STATE_TEXT)]).optional(),
  since: instant.optional(), until: instant.optional(),
  hasTiming: z.boolean().optional(), hasPhaseMarks: z.boolean().optional(),
  sortBy: z.enum(['createdAt', 'completedAt', 'elapsedMs', 'bucket', 'phase']).optional(),
  sortBucket: bucketName.optional(), sortPhase: z.enum(['pre-mark', 'unknown', ...jobPhases]).optional(),
  order: z.enum(['desc', 'asc']).optional(),
  limit: z.int().min(1).max(100).optional(), offset: z.int().nonnegative().optional(), includeActivity: z.boolean().optional(),
}).refine(q => q.sortBy !== 'bucket' || q.sortBucket, { path: ['sortBucket'], message: 'sortBucket required for bucket sorting' })
  .refine(q => q.sortBy !== 'phase' || q.sortPhase, { path: ['sortPhase'], message: 'sortPhase required for phase sorting' })
  .refine(q => !q.since || !q.until || Date.parse(q.since) <= Date.parse(q.until), { path: ['until'], message: 'until must be at or after since' });

/** Use the same completion as the run page. Dismissal ends the clock without changing the job's cleanup state. */
function currentTiming(job: Pick<Job, 'reportPath' | 'completedAt' | 'dismissedAt'>) {
  const end = job.completedAt ?? job.dismissedAt;
  const timing = end ? readTiming(job) : undefined;
  return timing && timing.completedAt === end ? timing : undefined;
}

export function queryRunTimings(c: Config, store: Store, input: z.infer<typeof runTimingInput>) {
  const { state = 'all', offset = 0, limit = 25, sortBy = 'createdAt' } = input;
  const now = Date.now(), since = input.since ? Date.parse(input.since) : -Infinity, until = input.until ? Date.parse(input.until) : Infinity;
  const projects = new Map(c.projects.map(p => [p.trackerProjectId, p]));
  const project = input.project?.toLowerCase(), ticket = input.ticket?.toUpperCase();
  const isFinished = (job: Job) => job.state === 'complete' || job.state === 'dismissed';
  const jobs = store.history().filter(job => {
    const p = projects.get(job.projectId);
    if (project && job.projectId !== input.project && p?.key.toLowerCase() !== project && p?.githubRepo.toLowerCase() !== project) return false;
    if (ticket && job.ticketKey !== ticket || input.jobId && job.id !== input.jobId || input.kind && job.kind !== input.kind) return false;
    const created = Date.parse(job.createdAt), finished = isFinished(job);
    if (created < since || created > until) return false;
    if (job.historyOnly && !finished) return false;
    if (state === 'active') return !finished;
    if (state === 'finished') return finished;
    return state === 'all' || job.state === state;
  });
  const events = Map.groupBy(store.timingEvents(jobs.map(job => job.id)), event => event.jobId);
  const wall = new Map<string, number>(), phases = new Map<string, number>();
  const runs = jobs.flatMap(job => {
    const phaseMarks: { phase: string; at: string }[] = [];
    // The shell and the milestone feed can describe the same request.
    const requests = new Set<string | number>();
    let turnFailureCount = 0, historyComplete = false;
    for (const event of events.get(job.id) ?? []) {
      if (event.kind === 'job.created') historyComplete = true;
      if (event.kind === 'job.phase' && event.phase && (jobPhases as readonly string[]).includes(event.phase))
        phaseMarks.push({ phase: event.phase, at: event.time });
      if (event.kind === 'thread.run_settled' && event.outcome === 'failed') turnFailureCount++;
      if (event.kind === 'thread.needs_input') requests.add(event.requestId);
    }
    // Absent marks are only evidence of an unmarked run if we have its start.
    const hasMarks = phaseMarks.length > 0;
    if (input.hasPhaseMarks !== undefined && (input.hasPhaseMarks !== hasMarks || (!hasMarks && !historyComplete))) return [];
    const timing = currentTiming(job);
    const rows = timing && wallClockRows.safeParse(timing.wallClock).data;
    if (input.hasTiming !== undefined && input.hasTiming !== !!rows) return [];

    const completedAt = job.completedAt ?? job.dismissedAt ?? null;
    const start = Date.parse(job.createdAt);
    const end = Math.max(start, completedAt ? Date.parse(completedAt) : isFinished(job) ? start : now);
    const phaseDurationsMs: Record<string, number> = {};
    let cursor = start, phase = historyComplete ? 'pre-mark' : 'unknown';
    const credit = (at: number) => {
      const next = Math.max(cursor, Math.min(at, end));
      const ms = next - cursor;
      phaseDurationsMs[phase] = (phaseDurationsMs[phase] ?? 0) + ms;
      phases.set(phase, (phases.get(phase) ?? 0) + ms);
      cursor = next;
    };
    for (const mark of phaseMarks) { credit(Date.parse(mark.at)); phase = mark.phase; }
    credit(end);
    const wallClock = rows ?? [];
    for (const { bucket, ms } of wallClock) wall.set(bucket, (wall.get(bucket) ?? 0) + ms);
    return [{
      jobId: job.id, threadId: job.threadId, projectId: job.projectId, project: projects.get(job.projectId)?.name ?? job.projectId,
      ticketKey: job.ticketKey, kind: job.kind, state: job.state, createdAt: job.createdAt, completedAt, elapsedMs: end - start,
      prUrls: job.prUrls, hasTiming: !!rows, historyComplete, turnFailureCount, needsInputCount: requests.size, phaseMarks, phaseDurationsMs, wallClock,
      ...input.includeActivity ? { activity: rows ? activitySummary.safeParse(timing?.activity).data ?? null : null } : {},
    }];
  });
  const value = (run: typeof runs[number]) => {
    switch (sortBy) {
      case 'bucket': return run.wallClock.find(row => row.bucket === input.sortBucket)?.ms ?? 0;
      case 'phase': return run.phaseDurationsMs[input.sortPhase!] ?? 0;
      case 'elapsedMs': return run.elapsedMs;
      case 'completedAt': return run.completedAt ? Date.parse(run.completedAt) : -Infinity;
      case 'createdAt': return Date.parse(run.createdAt);
    }
  };
  const direction = input.order === 'asc' ? 1 : -1;
  runs.sort((a, b) => direction * (value(a) - value(b)) || a.jobId.localeCompare(b.jobId));
  const shares = (totals: Map<string, number>) => {
    const total = [...totals.values()].reduce((sum, ms) => sum + ms, 0);
    return [...totals].map(([name, ms]) => ({ name, ms, share: total ? ms / total : 0 }));
  };
  const aggregate = {
    wallClock: shares(wall).map(({ name, ...rest }) => ({ bucket: name, ...rest })),
    phaseDurations: shares(phases).map(({ name, ...rest }) => ({ phase: name, ...rest })),
  };
  return { total: runs.length, aggregate, runs: runs.slice(offset, offset + limit) };
}

/** The run page's and report endpoint's view: the current completion's timing file with the formatter's rows. */
export function timingDetail(job: Pick<Job, 'reportPath' | 'completedAt' | 'dismissedAt'>) {
  const timing = currentTiming(job);
  if (!timing) return null;
  return { ...timing, rows: formatTimeReport(timing) };
}
const writeTiming = (job: Pick<Job, 'reportPath'>, timing: TimingFile) => writeAtomic(timingPath(job), JSON.stringify(timing) + '\n');

const MAX_ATTEMPTS = 3;
// One window per open store. Restarting still checks the durable reports.
const reported = new WeakMap<Store, Map<string, string>>();
// No GitHub client (a GitHub Enterprise host): every PR the run names becomes an `errors` entry.
const noGitHub: Pick<GitHub, 'prTimeline'> = { prTimeline: async () => { throw new Error('GitHub is not available'); } };

async function build(c: Config, store: Store, runtime: Runtime, github: Pick<GitHub, 'prTimeline'>, job: Job, previous?: TimingFile): Promise<TimingFile> {
  const errors: string[] = [];
  const local = await collectTimeline(runtime, store, job, c.projects.find(p => p.trackerProjectId === job.projectId)?.timing, errors);
  // A hosted retry can run after cleanup. Keep only phase evidence, never command text or receipt contents.
  if (previous?.runnerIntervals && !local.some(i => i.runnerPhase)) local.push(...previous.runnerIntervals);
  let report: { prUrls?: string[]; supersededBy?: string } = {};
  try { report = JSON.parse(readFileSync(job.reportPath, 'utf8')); } catch { /* A run without a readable report names its PRs on the job. */ }
  const hosted = await collectHosted(github, job, report);
  const timing: TimingFile = buildTimeReport(job, [...local, ...hosted.intervals], [...errors, ...hosted.errors]);
  if (timing.errors.length && timing.activity.runner) timing.runnerIntervals = local.filter(i => i.runnerPhase);
  return timing;
}

/**
 * One pass over the 30 most recently completed runs, from the scheduler's reconcile lane. A run gets `reports/<id>.timing.json` when it has
 * none or one from an earlier completion, and a ticket run then gets one Kanvil comment per completion. A partial report is
 * written and built again on a later pass; each partial or failed attempt is journaled as `job.timing-failed`, at most three
 * per completion, and the last partial report stands. Job state is never written.
 */
export async function sweepTimeReports(c: Config, store: Store, runtime: Runtime, tracker: Pick<Tracker, 'addComment'>, github: Pick<GitHub, 'prTimeline'> = noGitHub) {
  const jobs = store.finishedJobs(30, 'completed'), settled = reported.get(store) ?? new Map<string, string>();
  reported.set(store, settled);
  const window = new Set(jobs.map(job => job.id));
  for (const id of settled.keys()) if (!window.has(id)) settled.delete(id);
  for (const job of jobs) await captureTimeReport(c, store, runtime, job, github, tracker);
}

// Reconciliation captures the file under the job lock, before cleanup. Only the sweep posts comments.
// Use a timing-only end for dismissal: assigning job.completedAt would bypass cleanup verification.
export async function captureTimeReport(c: Config, store: Store, runtime: Runtime, source: Job, github: Pick<GitHub, 'prTimeline'> = noGitHub, tracker?: Pick<Tracker, 'addComment'>) {
  if (source.state === 'dismissed' && !source.completedAt && !source.prUrls.length && !source.lastExecutionAt && !source.thread) return;
  const job = { ...source, completedAt: source.completedAt ?? source.dismissedAt ?? null };
  const settled = reported.get(store);
  if (!job.completedAt || settled?.get(job.id) === job.completedAt) return;
  const existing = readTiming(job), current = existing?.completedAt === job.completedAt ? existing : undefined;
  if (!tracker && current) return;
  const commentTask = job.state === 'complete' ? job.taskId : null;
  if (current && !current.errors.length && (current.commentPostedAt || !commentTask)) {
    settled?.set(job.id, job.completedAt);
    return;
  }
  const attempts = store.events(Number.MAX_SAFE_INTEGER, job.id).filter(event => event.kind === 'job.timing-failed' && event.data.completedAt === job.completedAt).length;
  if (attempts >= MAX_ATTEMPTS) { settled?.set(job.id, job.completedAt); return; }
  const attempt = attempts + 1;
  try {
    let timing: TimingFile = current && !current.errors.length ? current : { ...await build(c, store, runtime, github, job, current), ...current?.commentPostedAt ? { commentPostedAt: current.commentPostedAt } : {} };
    if (timing !== current) {
      writeTiming(job, timing);
      // A journal entry for the run is what makes an open run page read its report again.
      if (!timing.errors.length) store.record('job.timing', `${jobLabel(job)} time report written`, { completedAt: job.completedAt }, job.id);
    }
    // A partial report waits for a fuller one before it is posted, unless this is its last attempt.
    if (tracker && commentTask && !timing.commentPostedAt && (!timing.errors.length || attempt === MAX_ATTEMPTS)) {
      const project = c.projects.find(p => p.trackerProjectId === job.projectId);
      if (!project) throw new Error('Project is not configured');
      await tracker.addComment(project.trackerProjectId, commentTask, timeReportComment(timing), commentRequestId(job));
      timing = { ...timing, commentPostedAt: new Date().toISOString() };
      writeTiming(job, timing);
    }
    if (!timing.errors.length) {
      if (tracker) settled?.set(job.id, job.completedAt);
    } else store.record('job.timing-failed', `${jobLabel(job)} time report is partial`, { completedAt: job.completedAt, attempt, errors: timing.errors }, job.id);
  } catch (error) {
    log('timing-failed', { jobId: job.id, attempt, error: safeError(error) });
    store.record('job.timing-failed', `${jobLabel(job)} time report failed`, { completedAt: job.completedAt, attempt, reason: safeError(error) }, job.id);
  }
  if (attempt === MAX_ATTEMPTS) settled?.set(job.id, job.completedAt);
}
