// Factory API tokens: one per MCP client, each granted only the permissions the owner picks.
// Only a token's SHA-256 hash is stored; the secret is shown once, when it is created or regenerated.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

export const PERMISSIONS = ['read', 'dispatch', 'stop', 'dismiss', 'plans'] as const;
export type Permission = typeof PERMISSIONS[number];
export type Token = { id: string; name: string; permissions: Permission[]; createdAt: string; lastUsedAt: string | null };

export const redactTokens = (text: string) => text.replace(/t3f_[A-Za-z0-9_-]{43}/g, '[redacted token]');
const hash = (secret: string) => createHash('sha256').update(secret).digest('hex');
const newSecret = () => `t3f_${randomBytes(32).toString('base64url')}`;

// Field errors for the token form, keyed by field.
export class TokenError extends Error {
  readonly fields: Record<string, string>;
  constructor(fields: Record<string, string>) { super(Object.values(fields).join('; ')); this.fields = fields; }
}
const input = z.object({ name: z.string().trim().min(1, 'Enter a name').max(100, 'Use at most 100 characters'), permissions: z.array(z.enum(PERMISSIONS)).default([]) }).strict();

type Row = { id: string; name: string; permissions: string; created_at: string; last_used_at: string | null };
const view = (row: Row): Token => ({ id: row.id, name: row.name, permissions: JSON.parse(row.permissions), createdAt: row.created_at, lastUsedAt: row.last_used_at });
const columns = 'id, name, permissions, created_at, last_used_at';

export class Tokens {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  constructor(db: DatabaseSync, now = Date.now) {
    this.db = db;
    this.now = now;
    // Revoked rows stay, so a name is unique only among active tokens.
    db.exec(`CREATE TABLE IF NOT EXISTS api_tokens(id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, permissions TEXT NOT NULL,
        created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS api_tokens_name ON api_tokens(name) WHERE revoked_at IS NULL;`);
  }
  private time() { return new Date(this.now()).toISOString(); }
  private get(id: string) {
    const row = this.db.prepare(`SELECT ${columns} FROM api_tokens WHERE id = ? AND revoked_at IS NULL`).get(id) as Row | undefined;
    return row && view(row);
  }
  private parse(body: unknown, id?: string) {
    const parsed = input.safeParse(body);
    if (!parsed.success) throw new TokenError(Object.fromEntries(parsed.error.issues.map(i => [String(i.path[0] ?? 'token'), i.message])));
    const { name, permissions } = parsed.data;
    if (this.db.prepare('SELECT 1 FROM api_tokens WHERE name = ? AND revoked_at IS NULL AND id IS NOT ?').get(name, id ?? null))
      throw new TokenError({ name: 'Another token has this name' });
    return { name, permissions: JSON.stringify([...new Set(permissions)]) };
  }
  list() {
    return (this.db.prepare(`SELECT ${columns} FROM api_tokens WHERE revoked_at IS NULL ORDER BY created_at, rowid`).all() as Row[]).map(view);
  }
  create(body: unknown) {
    const { name, permissions } = this.parse(body), id = randomUUID(), secret = newSecret();
    this.db.prepare('INSERT INTO api_tokens(id, name, hash, permissions, created_at) VALUES(?, ?, ?, ?, ?)').run(id, name, hash(secret), permissions, this.time());
    return { token: this.get(id)!, secret };
  }
  update(id: string, body: unknown) {
    if (!this.get(id)) return undefined;
    const { name, permissions } = this.parse(body, id);
    this.db.prepare('UPDATE api_tokens SET name = ?, permissions = ? WHERE id = ? AND revoked_at IS NULL').run(name, permissions, id);
    return this.get(id);
  }
  // A new secret for the same token: the old one stops working at once.
  regenerate(id: string) {
    const secret = newSecret();
    if (!this.db.prepare('UPDATE api_tokens SET hash = ? WHERE id = ? AND revoked_at IS NULL').run(hash(secret), id).changes) return undefined;
    return { token: this.get(id)!, secret };
  }
  revoke(id: string) {
    return this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(this.time(), id).changes > 0;
  }
  // The active token a secret belongs to. Use is recorded at most once a minute per token.
  authenticate(secret: string) {
    if (!/^t3f_[A-Za-z0-9_-]{43}$/.test(secret)) return undefined;
    const row = this.db.prepare(`SELECT ${columns} FROM api_tokens WHERE hash = ? AND revoked_at IS NULL`).get(hash(secret)) as Row | undefined;
    if (!row) return undefined;
    if (!row.last_used_at || this.now() - Date.parse(row.last_used_at) >= 60_000) {
      row.last_used_at = this.time();
      this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(row.last_used_at, row.id);
    }
    return view(row);
  }
}
