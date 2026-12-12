// The existing request record is shared by web, CLI, native submissions and the scheduler.
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export type Operation = {
  id: string; input: unknown; state: 'running' | 'done' | 'failed' | 'pending' | 'uncertain'; createdAt: string;
  result?: { code: number; data: any };
  command?: Record<string, unknown>;
  progress?: { phase: 'queued' | 'checking' | 'launching'; stage: string; acceptedAt: string; updatedAt: string; deadlineAt: string; controlReceivedAt?: string; schedulerAcceptedAt?: string; jobId?: string; threadId?: string; planId?: string };
};
function operationPath(stateDir: string, id: string) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Invalid request ID');
  return join(stateDir, 'web-requests', `${id}.json`);
}
export function readOperation(stateDir: string, id: string): Operation | undefined {
  const path = operationPath(stateDir, id);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
}
// A new inode is unindexed before publication, so a crash can only add a recovery read.
function publish(path: string, data: unknown, exclusive = false) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let moved = false;
  try {
    writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    if (exclusive) linkSync(temporary, path);
    else { renameSync(temporary, path); moved = true; }
  } finally { if (!moved) rmSync(temporary, { force: true }); }
}

export function saveOperation(stateDir: string, operation: Operation, exclusive = false) {
  const path = operationPath(stateDir, operation.id);
  mkdirSync(join(stateDir, 'web-requests'), { recursive: true, mode: 0o700 });
  publish(path, operation, exclusive);
}

// Keep the complement of the recovery set. Unknown files, replacements and older writers are
// always checked. A missing or interrupted index rebuild costs one scan, never a lost request.
export function savedOperations(stateDir: string, recoveryOnly = false): Operation[] {
  const dir = join(stateDir, 'web-requests');
  if (!existsSync(dir)) return [];
  const index = join(dir, '.settled-v1');
  let known = new Map<string, string>();
  if (recoveryOnly && existsSync(index)) {
    try { known = new Map(JSON.parse(readFileSync(index, 'utf8'))); }
    catch { /* Rebuild from the authoritative records. */ }
  }
  const next = new Map<string, string>(), result: Operation[] = [];
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9-]{36}\.json$/i.test(name)) continue;
    const path = join(dir, name);
    let stamp = '';
    if (recoveryOnly) {
      const stat = statSync(path, { bigint: true });
      stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      if (known.get(name) === stamp) { next.set(name, stamp); continue; }
    }
    const record = JSON.parse(readFileSync(path, 'utf8')) as Operation;
    if (record.id !== name.slice(0, -5)) throw new Error('Operation ID differs from its filename');
    if (recoveryOnly && (record.state === 'done' || record.state === 'failed')) next.set(name, stamp);
    else result.push(record);
  }
  if (recoveryOnly && (next.size !== known.size || [...next].some(([name, stamp]) => known.get(name) !== stamp))) {
    try { publish(index, [...next]); }
    catch { /* The next opener checks any unindexed records again. */ }
  }
  return result;
}
