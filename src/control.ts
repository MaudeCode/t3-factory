import { githubRepoPattern } from '../web/lib/format.js';
import type { CleanupRequest } from './cleanup.ts';
import { overridableLimits, dispatchProviderSchema, type DispatchProvider, type OverrideLimits } from './config.ts';
// The running scheduler answers commands over a Unix socket in its state directory, so the CLI and
// the web server hand work to the process that already holds the clients and the store instead of
// racing it for the SQLite claim. Without a running scheduler, callers fall back to doing the work.
import { createServer, request, type Server } from 'node:http';
import { existsSync, unlinkSync } from 'node:fs';
import { join, sep } from 'node:path';
import { z } from 'zod';
import type { Job } from './store.ts';
import { canonicalPath } from './workspace.ts';

export type ControlCommand =
  // callerCwd: an MCP dispatch with overrides, a model, a provider or an Epic, checked by refuseRunCaller.
  | { type: 'dispatch'; options: Record<string, unknown>; callerCwd?: string }
  | { type: 'wake'; reason?: string }
  | { type: 'once'; options: Record<string, unknown> }
  | { type: 'job-stop'; jobId: string }
  | { type: 'job-dismiss'; jobId: string; resetTicket: boolean }
  | { type: 'plan-cancel'; planId: string }
  | { type: 'plan-dismiss'; planId: string; taskId: string }
  | { type: 'plan-override'; planId: string; overrideLimits: OverrideLimits }
  | { type: 'plan-order'; planIds: string[] }
  | { type: 'session-dismiss'; taskId: string }
  | { type: 'triage-run' }
  | { type: 'triage-report'; ticketId: string; action: 'retry' | 'close' | 'promote'; override?: true }
  | { type: 'ticket'; key: string; agent?: true }
  | { type: 'cleanup'; input: CleanupRequest; operator?: string }
  | { type: 'cleanup-cancel'; inspectionId: string }
  | { type: 'health'; catalog?: 'sources' | 'model-catalog' };
export type ControlResult = { code: number; data: unknown };
export const controlPath = (stateDir: string) => join(stateDir, 'control.sock');

export function serveControl(stateDir: string, handle: (command: ControlCommand, receivedAt: string) => Promise<ControlResult>): Server {
  const path = controlPath(stateDir);
  if (existsSync(path)) unlinkSync(path); // A stale socket from a crashed run; the claim already proves we own the directory.
  const server = createServer((req, res) => {
    const receivedAt = new Date().toISOString();
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      let result: ControlResult;
      try {
        const command = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{"type":"health"}') as ControlCommand;
        result = await handle(command, receivedAt);
      } catch (error) { result = { code: 1, data: { message: String(error instanceof Error ? error.message : error).slice(0, 800) } }; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    });
  });
  server.listen(path);
  return server;
}

// null when no scheduler is listening, so the caller can do the work itself.
// A dispatch or a pass may take as long as the scheduler needs; the socket only gives up on it when the scheduler is gone.
export function callControl(stateDir: string, command: ControlCommand, timeoutMs = 0): Promise<ControlResult | null> {
  const socketPath = controlPath(stateDir);
  if (!existsSync(socketPath)) return Promise.resolve(null);
  // Only a failure before the request reached the scheduler means "no scheduler"; after that the outcome is unknown and
  // must not be retried locally, because the scheduler may already have started the work.
  const uncertain = { code: 1, data: { message: 'The scheduler stopped answering after taking the request. Check factory status before starting another run.', uncertain: true } };
  return new Promise(resolve => {
    let sent = false;
    const req = request({ socketPath, path: '/', method: 'POST', headers: { 'Content-Type': 'application/json' }, timeout: timeoutMs }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(uncertain); } });
    });
    req.on('finish', () => { sent = true; }); // the request body reached the socket, so the scheduler may act on it
    req.on('error', () => resolve(sent ? uncertain : null));
    if (timeoutMs) req.on('timeout', () => { req.destroy(); resolve(uncertain); });
    req.end(JSON.stringify(command));
  });
}

// Translate a CLI argument list into a control command, or undefined for commands the scheduler does not take.
export function commandFor(args: string[]): ControlCommand | undefined {
  // Older schedulers fall through to dispatch for unknown commands. They safely ignore extra health fields.
  if (args[0] === 'sources' || args[0] === 'model-catalog') return { type: 'health', catalog: args[0] };
  if (args[0] === 'once' || args[0] === 'doctor') return { type: 'once', options: { dryRun: args.includes('--dry-run'), doctor: args[0] === 'doctor' } };
  if (args[0] === 'job-stop' && args[1]) return { type: 'job-stop', jobId: args[1] };
  if (args[0] === 'job-dismiss' && args[1]) {
    const unknown = args.slice(2).find(arg => arg !== '--reset-ticket');
    if (unknown) throw new Error(`Unknown job-dismiss argument: ${unknown}`);
    return { type: 'job-dismiss', jobId: args[1], resetTicket: args.includes('--reset-ticket') };
  }
  if (args[0] === 'plan-cancel' && args[1]) return { type: 'plan-cancel', planId: args[1] };
  if (args[0] === 'plan-dismiss' && args[1] && args[2]) return { type: 'plan-dismiss', planId: args[1], taskId: args[2] };
  if (args[0] === 'plan-override' && args[1]) return { type: 'plan-override', planId: args[1], overrideLimits: dispatchOptions(args.slice(2)).overrideLimits ?? [] };
  if (args[0] === 'plan-order' && args[1]) return { type: 'plan-order', planIds: args.slice(1) };
  if (args[0] === 'cleanup-cancel' && args[1]) return { type: 'cleanup-cancel', inspectionId: args[1] };
  if (args[0] === 'session-dismiss' && args[1]) return { type: 'session-dismiss', taskId: args[1] };
  if (args[0] === 'triage-run') return { type: 'triage-run' };
  if (args[0] === 'ticket' && args[1]) return { type: 'ticket', key: args[1] };
  const owner = /^triage-(retry|close|promote)$/.exec(args[0] ?? '');
  if (owner && args[1]) return { type: 'triage-report', ticketId: args[1], action: owner[1] as 'retry' | 'close' | 'promote', ...args.includes('--override-limits') ? { override: true as const } : {} };
  if (args[0] !== 'dispatch') return undefined;
  return { type: 'dispatch', options: dispatchOptions(args.slice(1)) };
}
// The one parser for dispatch arguments, shared by the CLI and the socket.
export function dispatchOptions(args: string[]): { manual: true; requestId?: string; ticket?: string; reconcile?: string; upstream?: string; epic?: string; model?: string; provider?: DispatchProvider; overrideLimits?: OverrideLimits; dryRun?: boolean; chain?: 'first' | 'all'; agent?: true } {
  const options: ReturnType<typeof dispatchOptions> = { manual: true };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--ticket') { options.ticket = args[++i]; if (!options.ticket) throw new Error('--ticket requires a ticket key'); }
    else if (args[i] === '--request-id') options.requestId = z.uuid().parse(args[++i]);
    else if (args[i] === '--reconcile') { options.reconcile = args[++i]?.toUpperCase(); if (!/^[A-Z0-9]+-\d+$/.test(options.reconcile ?? '')) throw new Error('--reconcile requires a ticket key'); }
    else if (args[i] === '--upstream') {
      const value = args[++i];
      if (!githubRepoPattern.test(value ?? '')) throw new Error('--upstream requires owner/repo');
      options.upstream = value.toLowerCase();
    } else if (args[i] === '--epic') {
      const value = args[++i];
      if (!/^[\w-]{1,64}$/.test(value ?? '')) throw new Error('--epic requires an Epic ID');
      options.epic = value;
    } else if (args[i] === '--model') {
      const value = args[++i];
      if (!/^[a-z][a-z0-9-]*$/.test(value ?? '')) throw new Error('--model requires auto or a configured model ID');
      options.model = value;
    } else if (args[i] === '--provider') {
      options.provider = dispatchProviderSchema.parse(args[++i]);
    } else if (args[i] === '--chain') {
      const value = args[++i];
      if (value !== 'first' && value !== 'all') throw new Error('--chain requires first or all');
      options.chain = value;
    } else if (args[i] === '--override-limits') options.overrideLimits = true;
    else if (args[i] === '--override') {
      const value = (args[++i] ?? '').split(',').filter(Boolean);
      if (!value.length || value.some(l => !(overridableLimits as readonly string[]).includes(l))) throw new Error(`--override requires a comma-separated list of ${overridableLimits.join(', ')}`);
      options.overrideLimits = value as OverrideLimits;
    }
    else if (args[i] === '--dry-run') options.dryRun = true;
    else if (args[i] === '--agent') options.agent = true;
    else throw new Error(`Unknown dispatch argument: ${args[i]}`);
  }
  if (options.upstream && (options.ticket || options.chain)) throw new Error('--upstream cannot be combined with ticket options');
  if (options.epic && (options.ticket || options.chain || options.upstream)) throw new Error('--epic cannot be combined with ticket, chain or upstream options');
  if (options.reconcile && (options.ticket || options.chain || options.upstream || options.epic)) throw new Error('--reconcile names its own ticket and cannot be combined with ticket, chain, upstream or Epic options');
  if (options.provider && options.model && options.model !== 'auto') throw new Error('--provider requires automatic model selection');
  return options;
}

// Factory runs start their sessions in their worktree, so a dispatch sent from inside an unfinished run's worktree
// is that run's. A run may not lift limits or choose a model for the work it queues, and an upstream review may not
// queue an Epic (the owner starts those; a dry run starts nothing). A run launched since the last reconcile has no
// snapshot yet, so live T3 bindings come first; a checked run whose worktree is still unknown refuses, and so does a failed read.
export async function refuseRunCaller(command: ControlCommand, jobs: () => Job[], threads: () => Promise<readonly { id: string; worktreePath: string | null }[]>): Promise<ControlResult | undefined> {
  if (command.type !== 'dispatch' || typeof command.callerCwd !== 'string') return undefined;
  // Only owner requests omit `agent`; judge by that, not by which override options survived parsing.
  const options = command.options, overrides = !options.agent;
  const rule = overrides ? 'Factory runs cannot override limits or choose a model or provider' : options.epic !== undefined && !options.dryRun ? 'Upstream reviews cannot queue an Epic' : undefined;
  if (!rule) return undefined;
  const advice = overrides ? 'Dispatch without those arguments, or try again.' : 'Report the Epic for the owner to start.';
  const cwd = canonicalPath(command.callerCwd), checked = jobs().filter(j => j.state !== 'complete' && j.state !== 'dismissed' && (overrides || j.kind === 'upstream'));
  const live = checked.length ? await threads() : [];
  const refuse = (why: string) => ({ code: 1, data: { message: `${rule}: ${why}. ${advice}` } });
  for (const job of checked) {
    const worktree = live.find(t => t.id === job.threadId)?.worktreePath ?? job.thread?.worktreePath;
    if (!worktree) return refuse(`run ${job.id}'s worktree is not known yet`);
    if ((cwd + sep).startsWith(canonicalPath(worktree) + sep)) return refuse(`the caller is inside run ${job.id}'s worktree`);
  }
  return undefined;
}
