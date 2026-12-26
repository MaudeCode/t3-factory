import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Project } from './config.ts';
import { pullRequestRef, type GitHub, type PrTimeline } from './github-client.ts';
import { safeError } from './log.ts';
import { subagentDescendants } from './policy.ts';
import type { ConversationItem, Runtime } from './runtime.ts';
import type { Job, Store } from './store.ts';

export type IntervalKind = 'agent' | 'local-test' | 'local-build' | 'git' | 'github-cli' | 'command' | 'tool' | 'awaiting-human';
/** One span of a run's local activity. Intervals may overlap; the report decides which bucket shared time goes to. */
export interface LocalInterval { kind: IntervalKind; start: string; end: string; label?: string; phase: string; threadId: string; exitCode?: number; runnerPhase?: 'lockWaitMs' | 'buildMs' | 'simulatorMs' }
export type ReviewOutcome = 'completed' | 'timed-out' | 'rate-limited';
/** A span GitHub spent on a PR head the run pushed: a check run, its queue time, a merge queue attempt or a requested review. */
export interface HostedInterval { kind: 'hosted-ci' | 'hosted-ci-queue' | 'merge-queue' | 'hosted-review'; start: string; end: string; label: string; sha: string; conclusion?: string | null; outcome?: ReviewOutcome }
export type Interval = LocalInterval | HostedInterval;

// Checked in order against the whole command and each part between shell separators, so `cd repo && git status` is git.
const DEFAULT_COMMANDS: [RegExp, IntervalKind][] = [
  [/\b((?:npm|pnpm|yarn) (?:run )?test(?::[\w-]+)?|node --test|vitest|jest|pytest|cargo (test|nextest)|go test|swift test|xcodebuild\b.*\btest|blaze check)\b/, 'local-test'],
  [/\b((?:npm|pnpm|yarn) (?:run )?build(?::[\w-]+)?|tsc|cargo (build|check|clippy)|swift build|xcodebuild)\b/, 'local-build'],
  [/^git\b/, 'git'],
  [/^gh\b/, 'github-cli'],
];

/** A project's `timing.test` and `timing.build` patterns take precedence over the built-in table. */
function commandRules(timing?: Project['timing']): typeof DEFAULT_COMMANDS {
  return [
    ...(timing?.test ?? []).map((source): [RegExp, IntervalKind] => [new RegExp(source), 'local-test']),
    ...(timing?.build ?? []).map((source): [RegExp, IntervalKind] => [new RegExp(source), 'local-build']),
    ...DEFAULT_COMMANDS,
  ];
}
function classifyCommand(input: string, rules: typeof DEFAULT_COMMANDS): IntervalKind {
  const parts = [input.trim(), ...input.split(/&&|\|\||[;|\n]/).map(part => part.trim())];
  return rules.find(([pattern]) => parts.some(part => pattern.test(part)))?.[1] ?? 'command';
}

/** A job's window: createdAt to completedAt, or now while it runs. */
function jobWindow(job: Job) { return { start: Date.parse(job.createdAt), end: job.completedAt ? Date.parse(job.completedAt) : Date.now() }; }
function clip(start: number, end: number, window: { start: number; end: number }) {
  const from = Math.max(start, window.start), to = Math.min(end, window.end);
  return to > from ? { start: new Date(from).toISOString(), end: new Date(to).toISOString() } : undefined;
}

async function readAll(runtime: Runtime, threadId: string) {
  const items = new Map<string, ConversationItem>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await runtime.readConversation(threadId, cursor);
    for (const item of page.items) {
      const previous = items.get(item.id);
      if (!previous || Date.parse(item.updatedAt ?? item.startedAt) > Date.parse(previous.updatedAt ?? previous.startedAt)) items.set(item.id, item);
    }
    cursor = page.more && page.cursor ? page.cursor : undefined;
    if (cursor && seen.has(cursor)) break;
    if (cursor) seen.add(cursor);
  } while (cursor);
  // A wake can be in a newer turn and on a different page from the launch. Match within this thread only.
  const ordered = [...items.values()].sort((a, b) => a.ordinal - b.ordinal);
  const commands = new Map<string, ConversationItem[]>();
  const completions = new Map<string, ConversationItem>();
  for (const item of ordered) {
    if (item.command) {
      const input = item.command.input.trim(), launches = commands.get(input) ?? [];
      launches.push(item);
      commands.set(input, launches);
    }
    const wake = item.commandCompletion;
    if (!wake) continue;
    const launch = commands.get(wake.input)?.findLast(candidate => !completions.has(candidate.id) &&
      (!wake.sourceRunId || candidate.runId === wake.sourceRunId) && Date.parse(candidate.startedAt) <= Date.parse(item.startedAt));
    if (launch) completions.set(launch.id, item);
  }
  return { items: ordered, completions };
}

const seconds = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER / 1000);
const receipt = z.object({
  lockWaitSeconds: seconds.default(0), buildSeconds: seconds.default(0), simulatorSeconds: seconds.default(0),
  completedAt: z.iso.datetime({ offset: true }).optional(),
});
type RawInterval = Omit<LocalInterval, 'phase' | 'start' | 'end'> & { start: number; end: number };

// Durations without a finish timestamp are relative to the final receipt write. Only read ordinary
// files inside this worktree, never output paths named by a receipt or links to other checkouts.
async function runnerIntervals(job: Job, window: ReturnType<typeof jobWindow>): Promise<RawInterval[]> {
  const tree = job.workspaceCleanup?.path ?? job.dismissedWorktreePath ?? job.thread?.worktreePath;
  if (!tree || job.workspaceCleanedAt) return [];
  const build = join(tree, '.build'), root = join(build, 'xenon-results');
  const intervals: RawInterval[] = [];
  try {
    if (!(await lstat(tree)).isDirectory() || !(await lstat(build)).isDirectory() || !(await lstat(root)).isDirectory()) return [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('run-')) continue;
      try {
        const path = join(root, entry.name, 'run.json'), stat = await lstat(path);
        if (!stat.isFile() || stat.size > 1024 * 1024) continue;
        const data = receipt.parse(JSON.parse(await readFile(path, 'utf8')));
        let end = data.completedAt ? Date.parse(data.completedAt) : Math.round(stat.mtimeMs);
        if (end <= window.start || end > window.end) continue;
        for (const [runnerPhase, duration] of [['simulatorMs', data.simulatorSeconds], ['buildMs', data.buildSeconds], ['lockWaitMs', data.lockWaitSeconds]] as const) {
          const start = end - Math.round(duration * 1000);
          if (start < end) intervals.push({ kind: runnerPhase === 'buildMs' ? 'local-build' : 'local-test', runnerPhase, start, end, threadId: job.threadId });
          end = start;
        }
      } catch { /* An incomplete or incompatible receipt says nothing about the other runs. */ }
    }
  } catch { /* Runner output is optional. */ }
  return intervals;
}

/**
 * The job's local activity from its thread, every subagent thread under it and the journal, clipped to createdAt–completedAt
 * (now while it runs). Each interval carries the `job.phase` mark in effect at its start, or `unmarked` before the first.
 */
export async function collectTimeline(runtime: Runtime, store: Store, job: Job, timing?: Project['timing'], errors?: string[]): Promise<LocalInterval[]> {
  const window = jobWindow(job), windowEnd = window.end, rules = commandRules(timing);
  const raw = await runnerIntervals(job, window);
  const failed = (error: unknown) => {
    if (!errors) throw error;
    errors.push(`T3 thread: ${safeError(error)}`);
  };
  const threads = [job.threadId];
  try { threads.push(...subagentDescendants((await runtime.snapshot(true)).runs, job.threadId).map(run => run.id)); }
  catch (error) { failed(error); }
  for (const threadId of threads) {
    const turns = new Map<string, { start: number; end: number }>();
    const page = await readAll(runtime, threadId).catch(failed);
    if (!page) continue;
    const { items, completions } = page;
    for (const item of items) {
      if (item.commandCompletion) continue;
      const start = Date.parse(item.startedAt);
      const wake = completions.get(item.id);
      const end = item.completedAt ? Date.parse(item.completedAt) : wake ? Date.parse(wake.startedAt) : windowEnd;
      if (item.runId) {
        // Unfinished work keeps its turn open; a message ends at its last update.
        const work = item.type === 'command_execution' || item.type === 'dynamic_tool';
        const last = work ? end : Date.parse(item.completedAt ?? item.updatedAt ?? item.startedAt), turn = turns.get(item.runId);
        turns.set(item.runId, turn ? { start: Math.min(turn.start, start), end: Math.max(turn.end, last) } : { start, end: last });
      }
      if (item.command) {
        const exitCode = wake?.commandCompletion?.exitCode ?? item.command.exitCode;
        const finished = wake ? Math.max(Date.parse(wake.startedAt), end) : end;
        raw.push({ kind: classifyCommand(item.command.input, rules), start, end: finished, label: item.command.input, threadId, ...exitCode != null ? { exitCode } : {} });
      } else if (item.tool) raw.push({ kind: 'tool', start, end, label: item.tool.server ?? item.tool.name ?? undefined, threadId });
    }
    for (const turn of turns.values()) raw.push({ kind: 'agent', ...turn, threadId });
  }
  const events = store.events(Number.MAX_SAFE_INTEGER, job.id).sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.id - b.id);
  const resolved = new Map<string, number>();
  for (const { kind, data: { requestId }, time } of events) if (kind === 'thread.input_resolved' && typeof requestId === 'string' && !resolved.has(requestId)) resolved.set(requestId, Date.parse(time));
  // The milestone feed and reconciliation can both record one request; the first record starts it.
  const asked = new Set<string>();
  for (const event of events) {
    const requestId = event.data.requestId;
    if (event.kind !== 'thread.needs_input' || typeof requestId !== 'string' || asked.has(requestId)) continue;
    asked.add(requestId);
    raw.push({ kind: 'awaiting-human', start: Date.parse(event.time), end: resolved.get(requestId) ?? windowEnd, threadId: typeof event.data.threadId === 'string' ? event.data.threadId : job.threadId });
  }
  const marks = events.filter(event => event.kind === 'job.phase').map(event => ({ at: Date.parse(event.time), phase: String(event.data.phase) }));
  return raw.flatMap(({ start, end, label, ...interval }) => {
    const span = clip(start, end, window);
    if (!span) return [];
    const phase = marks.findLast(mark => mark.at <= Date.parse(span.start))?.phase ?? 'unmarked';
    return [{ ...interval, ...span, ...label ? { label } : {}, phase }];
  }).sort((a, b) => a.start.localeCompare(b.start) || a.threadId.localeCompare(b.threadId) || a.kind.localeCompare(b.kind));
}

// The software-factory request guard posts these as top-level PR comments; each reviewer answers as its own bot account.
const REVIEW_REQUEST = /^@(codex|coderabbitai)\s+review\b/i;
const REVIEWER_LOGINS: Record<string, string> = { codex: 'chatgpt-codex-connector', coderabbitai: 'coderabbitai' };
const RATE_LIMITED = /usage limits|rate limit(ed| exceeded)|review limit/i;
// Bots also comment while a review runs (Codex's summary, setup notice and security receipt, CodeRabbit's walkthrough). Only a
// rate-limit reply or Codex's code review receipt answers a request; reviews, reactions and checks answer it too.
const answers = (body: string) => RATE_LIMITED.test(body) || /codex-review-receipt:v1/.test(body) && !/Security Review/i.test(body);
// Forge stops waiting on a reviewer ten minutes after its request.
const REVIEW_DEADLINE_MS = 10 * 60_000;
const login = (author: string | null) => author?.replace(/\[bot\]$/i, '').toLowerCase() ?? '';
const reviewCheck = (name: string, app?: string | null) => /coderabbit/i.test(name) || /coderabbit/i.test(app ?? '') || name === 'Review Gate';

/**
 * Hosted CI, merge queue and review time on every head of the run's PRs (`job.prUrls`, the report's `prUrls` and `supersededBy`), clipped to
 * the job's window. A PR GitHub cannot read adds an `errors` entry; the other PRs' intervals are kept and nothing throws.
 */
export async function collectHosted(github: Pick<GitHub, 'prTimeline'>, job: Job, report: { prUrls?: string[]; supersededBy?: string }) {
  const window = jobWindow(job), errors: string[] = [];
  const raw: (Omit<HostedInterval, 'start' | 'end'> & { start: number; end: number })[] = [];
  const urls = [...job.prUrls ?? [], ...report.prUrls ?? [], ...report.supersededBy ? [report.supersededBy] : []];
  const prs = new Map<string, { repo: string; number: number }>();
  for (const url of urls) {
    let ref: ReturnType<typeof pullRequestRef>;
    try { ref = pullRequestRef(url); } catch { ref = undefined; }
    if (ref) prs.set(`${ref.repo}#${ref.number}`, { repo: ref.repo, number: Number(ref.number) });
    else errors.push(`${url}: not a GitHub pull request`);
  }
  await Promise.all([...prs].map(async ([name, { repo, number }]) => {
    let pr: PrTimeline;
    try { pr = await github.prTimeline(repo, number); } catch (error) { errors.push(`${name}: ${safeError(error)}`); return; }
    // A head counts from its first check suite, when GitHub saw the push; a head without one from its commit date.
    const heads = pr.commits.map(commit => ({ ...commit, at: Math.min(...commit.suites.map(suite => Date.parse(suite.createdAt))) }))
      .map(commit => ({ ...commit, at: Number.isFinite(commit.at) ? commit.at : Date.parse(commit.committedDate) })).sort((a, b) => a.at - b.at);
    for (const head of heads) for (const suite of head.suites) for (const run of suite.runs) {
      if (reviewCheck(run.name, suite.app)) continue;
      const queued = Date.parse(suite.createdAt), started = run.startedAt ? Date.parse(run.startedAt) : undefined, completed = run.completedAt ? Date.parse(run.completedAt) : window.end;
      if ((started ?? completed) > queued) raw.push({ kind: 'hosted-ci-queue', start: queued, end: started ?? completed, label: run.name, sha: head.oid });
      if (started !== undefined) raw.push({ kind: 'hosted-ci', start: started, end: completed, label: run.name, sha: head.oid, conclusion: run.conclusion });
    }
    // An attempt belongs to the head at entry, even if another push causes its removal.
    let queued: typeof raw[number] | undefined;
    for (const event of pr.timelineItems) {
      const at = Date.parse(event.createdAt);
      if (at > window.end) break;
      if (event.__typename === 'AddedToMergeQueueEvent') {
        if (queued) continue;
        const head = heads.findLast(commit => commit.at <= at);
        queued = { kind: 'merge-queue', label: 'Merge queue', sha: head?.oid ?? 'unknown', start: at, end: window.end };
        raw.push(queued);
      } else if (queued) {
        queued.end = at;
        queued.conclusion = event.__typename === 'MergedEvent' ? 'MERGED' : event.reason;
        queued = undefined;
      }
    }
    const requests = pr.comments.flatMap(comment => {
      const match = REVIEW_REQUEST.exec(comment.body.trim());
      return match && !Object.values(REVIEWER_LOGINS).includes(login(comment.author)) ? [{ reviewer: match[1].toLowerCase(), at: Date.parse(comment.createdAt) }] : [];
    }).sort((a, b) => a.at - b.at);
    for (const [index, request] of requests.entries()) {
      const head = heads.findLast(commit => commit.at <= request.at), bot = REVIEWER_LOGINS[request.reviewer];
      // Evidence answers this request only before Forge's deadline and until the reviewer is asked again; a comment or
      // reaction carries no SHA, so it must also precede the next push.
      const deadline = request.at + REVIEW_DEADLINE_MS;
      const answerBy = Math.min(deadline, requests.slice(index + 1).find(next => next.reviewer === request.reviewer)?.at ?? Infinity);
      const nextPush = heads.find(commit => commit.at > request.at)?.at ?? Infinity;
      const after = (time: number, until: number) => time > request.at && time <= until;
      const evidence: { at: number; limited: boolean }[] = [
        ...[...pr.comments.filter(comment => answers(comment.body)), ...pr.reactions.map(reaction => ({ ...reaction, body: '' }))].filter(answer => login(answer.author) === bot)
          .map(answer => ({ at: Date.parse(answer.createdAt), limited: RATE_LIMITED.test(answer.body) }))
          .filter(({ at }) => after(at, Math.min(answerBy, nextPush))),
        ...pr.reviews.filter(review => login(review.author) === bot && review.submittedAt && (!review.commit || review.commit.oid === head?.oid))
          .map(review => ({ at: Date.parse(review.submittedAt!), limited: false })).filter(({ at }) => after(at, answerBy)),
        ...request.reviewer === 'coderabbitai' && head ? [
          ...head.suites.flatMap(suite => suite.runs.filter(run => run.completedAt && reviewCheck(run.name, suite.app) && run.name !== 'Review Gate').map(run => Date.parse(run.completedAt!))),
          ...head.statuses.filter(status => /coderabbit/i.test(status.context) && !/^(PENDING|EXPECTED)$/.test(status.state)).map(status => Date.parse(status.createdAt)),
        ].filter(at => after(at, answerBy)).map(at => ({ at, limited: false })) : [],
      ];
      const first = evidence.sort((a, b) => a.at - b.at)[0];
      raw.push({ kind: 'hosted-review', start: request.at, end: first?.at ?? deadline, label: request.reviewer, sha: head?.oid ?? 'unknown',
        outcome: !first ? 'timed-out' : first.limited ? 'rate-limited' : 'completed' });
    }
  }));
  const intervals = raw.flatMap(({ start, end, ...interval }): HostedInterval[] => {
    const span = clip(start, end, window);
    return span ? [{ ...interval, ...span }] : [];
  }).sort((a, b) => a.start.localeCompare(b.start) || a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
  return { intervals, errors: errors.sort() };
}
