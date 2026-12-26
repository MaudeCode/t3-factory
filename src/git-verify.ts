import { githubRepoPattern } from '../web/lib/format.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Project } from './config.ts';
import { gh, pullRequestRef, pullRequestsSchema, type GitHub } from './github-client.ts';
import { mentionsTicket, threadsReferencingTicket } from './policy.ts';
import { readAll, ReadContext, readContext, backgroundCheckpoint, readPhase, waitFor } from './read-context.ts';
import type { RuntimeRun } from './runtime.ts';
import { assignedBranch, type Store, type Job } from './store.ts';
import { cleanupError, dirtyEntries, git } from './workspace.ts';

const publishedCommit = z.object({ sha: z.string(), commit: z.object({ verification: z.object({ verified: z.boolean(), reason: z.string() }) }) });

// Use the configured identity, not an inherited GIT_AUTHOR_* or GIT_COMMITTER_* override.
// Pin both endpoints before walking the range so the local and hosted reads name the same objects.
export async function verifyCommits(path: string, base: string, repository?: string) {
  if (repository !== undefined && !githubRepoPattern.test(repository)) throw new Error('Invalid GitHub repository');
  const [tip, head, name, email] = await Promise.all([
    git(path, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]),
    git(path, ['rev-parse', '--verify', 'HEAD']), git(path, ['config', 'user.name']), git(path, ['config', 'user.email']),
  ]);
  if (!name || !email) throw new Error('Configure the intended Git identity before publishing');
  const commits: string[] = [];
  const rows = await git(path, ['log', '--no-show-signature', '--format=%H%x00%an%x00%ae%x00%cn%x00%ce', `${tip}..${head}`]);
  if (!rows) throw new Error('No outgoing commits to verify');
  for (const row of rows.split('\n')) {
    const [sha, author, authorEmail, committer, committerEmail] = row.split('\0');
    if (author !== name || authorEmail !== email) throw new Error(`${sha} author differs from configured Git identity`);
    if (committer !== name || committerEmail !== email) throw new Error(`${sha} committer differs from configured Git identity`);
    try { await git(path, ['verify-commit', sha]); }
    catch { throw new Error(`${sha} signature missing or invalid. Verify signing configuration and sign before pushing.`); }
    commits.push(sha);
  }
  if (repository) for (const sha of commits) {
    const remote = publishedCommit.parse(await gh(['api', `repos/${repository}/commits/${sha}`]));
    const proof = remote.commit.verification;
    if (remote.sha !== sha || !proof.verified || proof.reason !== 'valid') throw new Error(`GitHub did not verify ${sha} (${proof.reason})`);
  }
  return commits;
}

export async function readMergedPullRequest(project: Project, ref: ReturnType<typeof pullRequestRef>, allowSupporting = false) {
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
export async function verifyMerged(project: Project, urls: string[], allowSupporting = false) {
  const refs = urls.map(pullRequestRef);
  if (allowSupporting && !refs.some(ref => ref?.repo === project.githubRepo.toLowerCase())) {
    throw new Error(`Completion report must include a PR in ${project.githubRepo}`);
  }
  for (const ref of refs) await readMergedPullRequest(project, ref, allowSupporting);
}
export async function released(project: Project, head: string, release = `refs/remotes/origin/${project.baseBranch}`, signal?: AbortSignal): Promise<boolean> {
  const repo = project.repoPath;
  if (await git(repo, ['merge-base', '--is-ancestor', head, release], signal).then(() => true, () => false)) return true;
  // A squash merge leaves no ancestry. The branch's whole tree committed once onto its merge base has the same
  // patch-id as the squash commit, so `git cherry` can find it in the release branch.
  try {
    const base = await git(repo, ['merge-base', head, release], signal);
    const tree = await git(repo, ['rev-parse', `${head}^{tree}`], signal);
    if (tree === await git(repo, ['rev-parse', `${base}^{tree}`], signal)) return true;
    const squashed = await git(repo, ['-c', 'user.name=forge', '-c', 'user.email=cleanup@forge.invalid', 'commit-tree', tree, '-p', base, '-m', 'squash-merge check'], signal);
    const cherry = await git(repo, ['cherry', release, squashed, base], signal);
    return cherry.split('\n').filter(Boolean).every(line => line.startsWith('-'));
  } catch { return false; }
}
// Verify against the remote release tip without mutating branch refs or trusting an old tracking ref.
export async function remoteReleaseTip(project: Project, signal?: AbortSignal): Promise<string> {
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
  if (!await released(project, head, tip, signal)) throw cleanupError('unmerged', 'Workspace HEAD is not verified merged into the remote release branch');
  return tip;
}
export async function branchTip(project: Project, branch: string): Promise<string> {
  return git(project.repoPath, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]).catch(() => '');
}
// Every commit a ref has pointed at, newest first, with how it got there; empty when Git keeps no reflog for it.
async function refHistory(path: string, ref: string): Promise<{ head: string; action: string }[]> {
  return (await git(path, ['reflog', 'show', '--format=%H %gs', ref]).catch(() => '')).split('\n').filter(Boolean)
    .map(line => { const [head, ...action] = line.split(' '); return { head, action: action.join(' ') }; });
}
// Entries that only moved a ref to a commit that already existed. Any other entry may have made the commit here.
const checkout = /^(?:reset: moving to |checkout: moving from |branch: (?:Created from|Reset to) |(?:merge|pull)\b[^:]*: Fast-forward$)/;
// Only the creation commit or a verified independent merge can be the final head. A released reflog entry is
// work published straight to the release branch, unless the checkout only visited it: a commit made here never is.
export async function untouchedHead(project: Project, branch: string, worktreePath?: string | null, supersession?: { head: string; tip: string }): Promise<string> {
  const history = await refHistory(project.repoPath, `refs/heads/${branch}`), created = history.at(-1)?.head;
  if (!created) return '';
  const tips = [await branchTip(project, branch)];
  // A leftover directory without its .git link is no checkout; only the branch refs can speak for it.
  if (worktreePath && existsSync(join(worktreePath, '.git'))) { tips.push(await git(worktreePath, ['rev-parse', 'HEAD'])); history.push(...await refHistory(worktreePath, 'HEAD')); }
  const expected = supersession?.head ?? created;
  if (!tips.every(head => head === expected) || !await released(project, created, supersession?.tip)) return '';
  const made = new Set(history.filter(entry => !checkout.test(entry.action)).map(entry => entry.head));
  for (const head of made) {
    if (head !== created && head !== supersession?.head && await released(project, head, supersession?.tip)) return '';
  }
  return expected;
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
export async function historicalArtifacts(project: Project, history: Job[], threads: readonly RuntimeRun[], expectedBranch?: string, store?: Store, persist = true) {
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
      // Agents may push the Forge branch under another name; the local branch tip then identifies the delivered PR.
      if (pr.headRefName !== branch && await branchTip(project, branch) !== pr.headRefOid) continue;
      branches.set(branch, pr.headRefOid); branches.set(pr.headRefName, pr.headRefOid);
      await release(pr.headRefOid);
      break;
    }
  }
  return { branches, inactiveThreads };
}

const githubClients = new WeakMap<Store, Pick<GitHub, 'pullRequests'>>();
const repositoryReads = new WeakMap<Store, { context: ReadContext; entries: Map<string, { at?: number; settled: boolean; pending: Promise<unknown> }> }>();
function repositoryRead<T>(store: Store, key: string, read: () => Promise<T>, fresh = false): Promise<T> {
  let cache = repositoryReads.get(store);
  if (!cache) {
    cache = { context: new ReadContext(), entries: new Map() }; repositoryReads.set(store, cache);
    const owned = cache;
    store.onClose = () => { owned.context.controller.abort(new Error('Forge ledger closed')); owned.entries.clear(); };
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

export function setGitHubClient(store: Store, client: Pick<GitHub, 'pullRequests'>) {
  githubClients.set(store, client);
}

export function repositoryRefs(project: Project, store: Store, fresh = false) {
  return repositoryRead(store, `refs:${project.repoPath}`, () => git(project.repoPath, ['for-each-ref', '--format=%(refname)\t%(objectname)', 'refs/heads', 'refs/remotes']), fresh);
}

export async function openPullRequests(project: Project, store?: Store, fresh = false) {
  const read = async () => {
    const client = store && githubClients.get(store);
    return pullRequestsSchema.parse(client ? await client.pullRequests(project.githubRepo) : await gh(['pr', 'list', '--repo', project.githubRepo, '--state', 'open', '--limit', '1000', '--json', 'title,headRefName']));
  };
  return store ? repositoryRead(store, `prs:${project.githubRepo}`, read, fresh) : read();
}
// Extend historical release checks to explicit settlements outside Forge, without releasing any Forge-owned work by this path.
export async function ticketArtifacts(project: Project, key: string, taskId: string, threads: readonly RuntimeRun[], jobs: Job[], store: Store, prs: Promise<Awaited<ReturnType<typeof openPullRequests>>>, persist: boolean) {
  // As with threads, the title and branch say which ticket a PR delivers. Its description also names related tickets.
  const openPR = (await prs).some(pr => mentionsTicket(`${pr.title}\n${pr.headRefName}`, key));
  const history = store.history(taskId).filter(j => !j.historyOnly && ['complete', 'dismissed'].includes(j.state));
  const artifacts = await historicalArtifacts(project, history, threads, undefined, store, persist);
  for (const thread of threadsReferencingTicket(threads, project.runtimeProjectId, key)) {
    if (thread.settlement !== 'settled' || thread.phase() === 'executing' || thread.phase() === 'waiting-on-human' || thread.hasActiveRun || thread.pendingInput || thread.backgroundWork.length || !thread.branch || !thread.worktreePath || !existsSync(thread.worktreePath)) continue;
    if (jobs.some(j => j.threadId === thread.id) || store.jobIdsForThreads([thread.id]).length) continue;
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

// Refs that name the ticket, apart from released Forge branches at their verified heads.
export function conflictingRefs(key: string, refs: string, released: Map<string, string>) {
  return refs.split('\n').map(line => line.split('\t')).filter(([ref, head]) => mentionsTicket(ref, key) &&
    ![...released].some(([branch, mergedHead]) => head === mergedHead && (ref === `refs/heads/${branch}` || ref.startsWith('refs/remotes/') && ref.endsWith(`/${branch}`)))).map(([ref]) => ref);
}
export const branchConflict = (key: string, refs: string, released: Map<string, string>) => conflictingRefs(key, refs, released).length > 0;
