import { githubRepoPattern } from '../web/lib/format.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { readContext, readPhase, waitFor } from './read-context.ts';

const exec = promisify(execFile);
export async function gh(args: string[]): Promise<unknown> {
  return readPhase('github.read', async signal => JSON.parse((await exec('gh', args, { timeout: 30_000, maxBuffer: 3_000_000, signal })).stdout));
}

export const pullRequestsSchema = z.array(z.object({ title: z.string(), headRefName: z.string() }));
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const pageSchema = z.object({ repository: z.object({ pullRequests: z.object({ nodes: pullRequestsSchema, pageInfo }) }) });
const query = 'query($owner:String!,$repo:String!,$cursor:String){repository(owner:$owner,name:$repo){pullRequests(states:OPEN,first:100,after:$cursor){nodes{title headRefName}pageInfo{hasNextPage endCursor}}}}';

const releasesSchema = z.object({ repository: z.object({ releases: z.object({ nodes: z.array(z.object({ tagName: z.string(), isDraft: z.boolean(), description: z.string().nullable() })), pageInfo }) }) });
const releasesQuery = 'query($owner:String!,$repo:String!,$cursor:String){repository(owner:$owner,name:$repo){releases(first:50,after:$cursor){nodes{tagName isDraft description}pageInfo{hasNextPage endCursor}}}}';
export type Release = z.infer<typeof releasesSchema>['repository']['releases']['nodes'][number];

const author = z.object({ login: z.string() }).nullable().transform(actor => actor?.login ?? null);
const truncated = z.object({ hasNextPage: z.boolean() });
const checkRun = z.object({ name: z.string(), startedAt: z.string().nullable(), completedAt: z.string().nullable(), conclusion: z.string().nullable() });
// The rollup selects current checks, unlike the historical suites used by time reports.
const gateQuery = `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){
  state isDraft headRefOid timelineItems(last:1,itemTypes:[READY_FOR_REVIEW_EVENT]){nodes{...on ReadyForReviewEvent{createdAt}}}
  commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{
    ...on CheckRun{name status conclusion completedAt isRequired(pullRequestNumber:$number) checkSuite{status workflowRun{id runAttempt createdAt}}}
    ...on StatusContext{state isRequired(pullRequestNumber:$number)}
  }}}}}}
}}}`;
const gateContext = z.union([
  checkRun.omit({ startedAt: true }).extend({ status: z.string(), isRequired: z.boolean(), checkSuite: z.object({
    status: z.string(), workflowRun: z.object({ id: z.string().min(1), runAttempt: z.number().int().positive(), createdAt: z.iso.datetime() }).nullable(),
  }) }),
  z.object({ state: z.string(), isRequired: z.boolean() }),
]);
const gateSchema = z.object({ repository: z.object({ pullRequest: z.object({
  state: z.string(), isDraft: z.boolean(), headRefOid: z.string(),
  timelineItems: z.object({ nodes: z.array(z.object({ createdAt: z.iso.datetime() })) }),
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({ oid: z.string(), statusCheckRollup: z.object({
    contexts: z.object({ nodes: z.array(gateContext), pageInfo }),
  }).nullable() }) })) }),
}) }) });

const commitSchema = z.object({
  oid: z.string(), committedDate: z.string(),
  checkSuites: z.object({ nodes: z.array(z.object({ createdAt: z.string(), app: z.object({ slug: z.string() }).nullable(), checkRuns: z.object({ nodes: z.array(checkRun), pageInfo: truncated }).nullable() })), pageInfo: truncated }).nullable(),
  // A status context carries one timestamp: when its current state was posted.
  status: z.object({ contexts: z.array(z.object({ context: z.string(), state: z.string(), createdAt: z.string() })) }).nullable(),
});
const comment = z.object({ author, createdAt: z.string(), body: z.string() });
const review = z.object({ author, submittedAt: z.string().nullable(), body: z.string(), commit: z.object({ oid: z.string() }).nullable() });
// Codex answers a clean review with a PR-body thumbs-up alone.
const reaction = z.object({ user: author, createdAt: z.string() }).transform(({ user, createdAt }) => ({ author: user, createdAt }));
const queueEvent = z.discriminatedUnion('__typename', [
  z.object({ __typename: z.literal('AddedToMergeQueueEvent'), createdAt: z.iso.datetime() }),
  z.object({ __typename: z.literal('RemovedFromMergeQueueEvent'), createdAt: z.iso.datetime(), reason: z.string().nullable() }),
  z.object({ __typename: z.literal('MergedEvent'), createdAt: z.iso.datetime() }),
]);
const connection = <T extends z.ZodType>(node: T) => z.object({ nodes: z.array(node), pageInfo }).optional();
const timelineSchema = z.object({ repository: z.object({ pullRequest: z.object({
  commits: connection(z.object({ commit: commitSchema })), comments: connection(comment), reviews: connection(review), reactions: connection(reaction), timelineItems: connection(queueEvent),
}).nullable() }).nullable() });
const TIMELINE_CONNECTIONS = ['commits', 'comments', 'reviews', 'reactions', 'timelineItems'] as const;
// Each connection pages on its own cursor and drops out of the query once read. Nested sizes keep one page under GitHub's node limit.
const timelineQuery = 'query($owner:String!,$repo:String!,$number:Int!,$commits:String,$comments:String,$reviews:String,$reactions:String,$timelineItems:String,$commitsPage:Boolean!,$commentsPage:Boolean!,$reviewsPage:Boolean!,$reactionsPage:Boolean!,$timelineItemsPage:Boolean!){repository(owner:$owner,name:$repo){pullRequest(number:$number){'
  + 'commits(first:30,after:$commits)@include(if:$commitsPage){nodes{commit{oid committedDate checkSuites(first:20){nodes{createdAt app{slug}checkRuns(first:50){nodes{name startedAt completedAt conclusion}pageInfo{hasNextPage}}}pageInfo{hasNextPage}}status{contexts{context state createdAt}}}}pageInfo{hasNextPage endCursor}}'
  + 'comments(first:100,after:$comments)@include(if:$commentsPage){nodes{author{login}createdAt body}pageInfo{hasNextPage endCursor}}'
  + 'reviews(first:100,after:$reviews)@include(if:$reviewsPage){nodes{author{login}submittedAt body commit{oid}}pageInfo{hasNextPage endCursor}}'
  + 'reactions(first:100,content:THUMBS_UP,after:$reactions)@include(if:$reactionsPage){nodes{user{login}createdAt}pageInfo{hasNextPage endCursor}}'
  + 'timelineItems(first:100,after:$timelineItems,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT,MERGED_EVENT])@include(if:$timelineItemsPage){'
  + 'nodes{__typename ...on AddedToMergeQueueEvent{createdAt} ...on RemovedFromMergeQueueEvent{createdAt reason} ...on MergedEvent{createdAt}}pageInfo{hasNextPage endCursor}}}}}';
const TIMELINE_LIMIT = 1000;

export interface PrTimeline {
  commits: { oid: string; committedDate: string; suites: { createdAt: string; app: string | null; runs: z.infer<typeof checkRun>[] }[]; statuses: { context: string; state: string; createdAt: string }[] }[];
  comments: z.infer<typeof comment>[];
  reviews: z.infer<typeof review>[];
  reactions: z.infer<typeof reaction>[];
  timelineItems: z.infer<typeof queueEvent>[];
}

/** `https://github.com/owner/repo/pull/12` as a lowercased repository and number; anything else is undefined. */
export function pullRequestRef(url: string) {
  const parsed = new URL(url);
  if (parsed.origin !== 'https://github.com' || parsed.username || parsed.password) return;
  const match = /^\/([^/]+\/[^/]+)\/pull\/(\d+)$/i.exec(parsed.pathname);
  if (match && githubRepoPattern.test(match[1])) return { repo: match[1].toLowerCase(), number: match[2] };
}

/** The service owns one authenticated HTTP session; standalone commands retain the CLI path. */
export class GitHub {
  private credential?: Promise<string>;
  private readonly abort = new AbortController();
  private readonly token: (signal?: AbortSignal) => Promise<string>;
  private readonly request: typeof fetch;
  private readonly endpoint: string;
  constructor(token: (signal?: AbortSignal) => Promise<string> = async signal => {
    const { stdout } = await exec('gh', ['auth', 'token', '--hostname', 'github.com'], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, signal });
    return stdout.trim();
  }, request: typeof fetch = (...args) => fetch(...args), endpoint = 'https://api.github.com/graphql') { this.token = token; this.request = request; this.endpoint = endpoint; }
  private connect() {
    this.abort.signal.throwIfAborted();
    if (!this.credential) {
      const pending = this.token(this.abort.signal).then(value => { if (!value.trim()) throw new Error('GitHub authentication returned no credential'); return value.trim(); });
      this.credential = pending;
      void pending.catch(() => { if (this.credential === pending) this.credential = undefined; });
    }
    return this.credential;
  }
  close() { this.abort.abort(new Error('GitHub client closed')); this.credential = undefined; }
  /** One paged read of a repository: its owner and name, and a signal bounding every page to 30 seconds in all. */
  private read(repository: string, signal?: AbortSignal) {
    this.abort.signal.throwIfAborted();
    if (!githubRepoPattern.test(repository)) throw new Error('Invalid GitHub repository');
    const [owner, repo] = repository.split('/');
    return { owner, repo, stop: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30000), ...signal ? [signal] : []]) };
  }
  private async graphql(text: string, variables: Record<string, unknown>, stop: AbortSignal): Promise<unknown> {
    let response: Response | undefined;
    for (let attempt = 0; ; attempt++) {
      const credential = this.connect(), token = await waitFor(credential, stop);
      response = await this.request(this.endpoint, { method: 'POST', redirect: 'error', signal: stop, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'forge' }, body: JSON.stringify({ query: text, variables }) });
      if (response.status !== 401 || attempt) break;
      await response.body?.cancel();
      if (this.credential === credential) this.credential = undefined; // A sibling may already be refreshing it.
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`GitHub read returned HTTP ${response.status}`); }
    const payload = z.object({ errors: z.array(z.unknown()).optional(), data: z.unknown() }).parse(await response.json());
    if (payload.errors?.length) throw new Error('GitHub query returned partial or failed data');
    return payload.data;
  }
  /** Every page of one connection of a repository. */
  private async pages<T>(repository: string, text: string, page: (data: unknown) => { nodes: T[]; pageInfo: z.infer<typeof pageInfo> }, what: string, signal?: AbortSignal, variables = {}) {
    const { owner, repo, stop } = this.read(repository, signal);
    const rows: T[] = [], cursors = new Set<string>(); let cursor: string | null = null;
    for (;;) {
      const { nodes, pageInfo } = page(await this.graphql(text, { owner, repo, cursor, ...variables }, stop));
      rows.push(...nodes);
      if (rows.length > 1000 || pageInfo.hasNextPage && rows.length >= 1000) throw new Error(`GitHub ${what} inventory exceeds its verified limit`);
      if (!pageInfo.hasNextPage) return rows;
      const next = pageInfo.endCursor;
      if (!next || cursors.has(next) || !nodes.length) throw new Error(`GitHub returned an invalid ${what} cursor`);
      cursors.add(next); cursor = next;
    }
  }
  pullRequests(repository: string, signal = readContext()?.signal) { return this.pages(repository, query, data => pageSchema.parse(data).repository.pullRequests, 'pull request', signal); }
  /** Every release with its notes, drafts included. */
  releases(repository: string, signal = readContext()?.signal) { return this.pages(repository, releasesQuery, data => releasesSchema.parse(data).repository.releases, 'release', signal); }
  /** A ready PR's current rollup. Discard the whole read if the PR changes beneath pagination. */
  async prGates(repository: string, number: number, head: string, signal = readContext()?.signal) {
    let readyAt: string | undefined, changed = false;
    const checks = await this.pages(repository, gateQuery, data => {
      const pr = gateSchema.parse(data).repository.pullRequest;
      const commit = pr.commits.nodes[0]?.commit, contexts = commit?.statusCheckRollup?.contexts;
      const ready = pr.timelineItems.nodes[0]?.createdAt ?? '';
      if (pr.state !== 'OPEN' || pr.isDraft || head !== pr.headRefOid || head !== commit?.oid || !contexts ||
          (readyAt !== undefined && readyAt !== ready)) {
        changed = true;
        return { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
      }
      readyAt = ready;
      return contexts;
    }, 'pull request check', signal, { number });
    return { checks: changed ? [] : checks, ready: Date.parse(readyAt ?? '') || 0 };
  }
  /** A pull request's commits with their check runs and timestamped statuses, its top-level comments, reviews, thumbs-up reactions and merge queue events, every page. */
  async prTimeline(repository: string, number: number, signal = readContext()?.signal): Promise<PrTimeline> {
    const { owner, repo, stop } = this.read(repository, signal);
    const result: PrTimeline = { commits: [], comments: [], reviews: [], reactions: [], timelineItems: [] }, seen = new Set<string>();
    // A cursor is null before the first page and false once its connection is read.
    const cursors = Object.fromEntries(TIMELINE_CONNECTIONS.map(key => [key, null])) as Record<typeof TIMELINE_CONNECTIONS[number], string | null | false>;
    while (TIMELINE_CONNECTIONS.some(key => cursors[key] !== false)) {
      const pending = TIMELINE_CONNECTIONS.filter(key => cursors[key] !== false);
      const pr = timelineSchema.parse(await this.graphql(timelineQuery, { owner, repo, number,
        ...Object.fromEntries(TIMELINE_CONNECTIONS.flatMap(key => [[key, cursors[key] || null], [`${key}Page`, cursors[key] !== false]])) }, stop)).repository?.pullRequest;
      if (!pr) throw new Error('GitHub pull request not found');
      if (pending.some(key => !pr[key])) throw new Error('GitHub pull request timeline returned partial or failed data');
      for (const { commit } of pr.commits?.nodes ?? []) {
        if (commit.checkSuites?.pageInfo.hasNextPage || commit.checkSuites?.nodes.some(suite => suite.checkRuns?.pageInfo.hasNextPage)) throw new Error('GitHub check runs exceed their verified limit');
        result.commits.push({ oid: commit.oid, committedDate: commit.committedDate, statuses: commit.status?.contexts ?? [], suites: (commit.checkSuites?.nodes ?? []).map(suite => ({ createdAt: suite.createdAt, app: suite.app?.slug ?? null, runs: suite.checkRuns?.nodes ?? [] })) });
      }
      result.comments.push(...pr.comments?.nodes ?? []); result.reviews.push(...pr.reviews?.nodes ?? []); result.reactions.push(...pr.reactions?.nodes ?? []);
      result.timelineItems.push(...pr.timelineItems?.nodes ?? []);
      for (const key of pending) {
        const page = pr[key]!;
        if (result[key].length > TIMELINE_LIMIT) throw new Error('GitHub pull request timeline exceeds its verified limit');
        const next = page.pageInfo.endCursor;
        if (!page.pageInfo.hasNextPage) { cursors[key] = false; continue; }
        if (!next || seen.has(`${key}:${next}`) || !page.nodes.length) throw new Error('GitHub returned an invalid pull request cursor');
        seen.add(`${key}:${next}`); cursors[key] = next;
      }
    }
    result.timelineItems.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return result;
  }
}
