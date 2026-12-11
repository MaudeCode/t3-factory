import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { applyEdits, modify, parse } from 'jsonc-parser';
import type { Tracker } from './tracker.ts';
import type { Runtime } from './runtime.ts';
import { repoFromDescription } from '../web/lib/format.js';
import { configSchema, SUPPORTED_DRIVERS, loadConfig, defaultConfigPath, SUPPORTED_PROVIDERS, type Config, type ProviderConfigKey } from './config.ts';
import { legacyConfigKeys } from './migration.ts';

const formattingOptions = { insertSpaces: true, tabSize: 2 };
const replace = (file: string, text: string) => { writeFileSync(`${file}.tmp`, text, { mode: 0o600 }); renameSync(`${file}.tmp`, file); };
// Set values in the config file in place, keeping its comments and layout.
export function editConfig(file: string, edits: [path: (string | number)[], value: unknown][]) {
  let text = readFileSync(file, 'utf8');
  for (const [path, value] of edits) text = applyEdits(text, modify(text, path, value, { formattingOptions }));
  replace(file, text);
}

// A weekly reset this much later than the one `offAt` was taken from is the next window: the reset came early.
const RESET_MOVED_MS = 3_600_000;
// Apply the schedule's due timers to the config file: each sets automation and the queue, they fire in time order, off wins
// a tie, and each clears itself. `resets` reads each provider's weekly reset as last seen. Returns the switches' new value
// and why, or nothing when no timer is due.
export function applySchedule(file: string, c: Pick<Config, 'schedule'>, resets: () => Partial<Record<ProviderConfigKey, string>>, now = Date.now()) {
  const { onAt, offAt, offAtReset } = c.schedule;
  const early = !!offAt && !!offAtReset && Date.parse(resets()[offAtReset] ?? '') > Date.parse(offAt) + RESET_MOVED_MS;
  const fired = [
    ...onAt && Date.parse(onAt) <= now ? [{ key: 'onAt', at: Date.parse(onAt), enabled: true }] : [],
    ...offAt && (Date.parse(offAt) <= now || early) ? [{ key: 'offAt', at: Math.min(Date.parse(offAt), now), enabled: false }] : [],
  ].sort((a, b) => a.at - b.at);
  const last = fired.at(-1);
  if (!last) return;
  editConfig(file, [[['enabled'], last.enabled], [['queue', 'enabled'], last.enabled], ...fired.map(f => [['schedule', f.key], null] as [string[], null]), ...fired.some(f => !f.enabled) ? [[['schedule', 'offAtReset'], null] as [string[], null]] : []]);
  const reset = offAtReset && SUPPORTED_PROVIDERS.find(p => p.key === offAtReset)?.name;
  return { enabled: last.enabled, text: `Automation and queued runs turned ${last.enabled ? 'on by the schedule' : reset ? `off at the ${reset} weekly reset` : 'off by the schedule'}` };
}

export function saveSettings(input: unknown, file = process.env.T3_FACTORY_CONFIG ?? defaultConfigPath) {
  const { base, config } = input as { base?: unknown; config?: unknown };
  const next = configSchema.parse(config), previous = configSchema.parse(base);
  if (JSON.stringify(loadConfig(file)) !== JSON.stringify(previous)) throw new Error('Settings changed since this window opened. Reload before saving.');
  let text = readFileSync(file, 'utf8');
  // Migrate legacy connector keys first so the edits below land on the keys the schema reads.
  for (const [from, to, value] of legacyConfigKeys(parse(text))) {
    text = applyEdits(text, modify(text, to, value, { formattingOptions }));
    text = applyEdits(text, modify(text, from, undefined, { formattingOptions }));
  }
  // Edits descend into the parsed values only where the file holds the same shape: a value the schema normalized
  // (a bare priority label read as a rank of one) is replaced whole rather than indexed into.
  const update = (before: unknown, after: unknown, path: (string | number)[], stored: unknown) => {
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    const isObject = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
    if (isObject(before) && isObject(after) && (stored === undefined || isObject(stored))) {
      const a = before as Record<string, unknown>, b = after as Record<string, unknown>, s = stored as Record<string, unknown> | undefined;
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) update(a[key], b[key], [...path, key], s?.[key]);
    } else if (Array.isArray(before) && Array.isArray(after) && before.length === after.length && (stored === undefined || (Array.isArray(stored) && stored.length === before.length))) {
      after.forEach((value, i) => update(before[i], value, [...path, i], (stored as unknown[] | undefined)?.[i]));
    } else text = applyEdits(text, modify(text, path, after, { formattingOptions }));
  };
  update(previous, next, [], parse(text));
  // Reject stale UI snapshots and replace the file atomically.
  if (JSON.stringify(loadConfig(file)) !== JSON.stringify(previous)) throw new Error('Settings changed while saving. Reload before saving.');
  replace(file, text);
  return next;
}

export async function modelCatalog(runtime: Runtime) {
  const providers = await runtime.providers();
  return { providers: providers.filter(p => (SUPPORTED_DRIVERS as readonly string[]).includes(p.driver))
    .map(({ instanceId, driver, status, enabled, installed, models }) => ({ instanceId, driver, status, enabled, installed, models })) };
}

async function trackerCatalog(tracker: Tracker) {
  const workspaces = await tracker.workspaces();
  const projects = await tracker.projects(true);
  const labels = await tracker.labels(projects);
  const columns = await Promise.all(projects.map(async p => [p.id, await tracker.columns(p.id)] as const));
  return {
    name: tracker.name, workspaces, labels, columns: Object.fromEntries(columns),
    projects: projects.map(({ id, workspaceId, name, slug, description }) => ({ id, workspaceId, name, slug, githubRepo: repoFromDescription(description) })),
  };
}

const catalogs = new WeakMap<Tracker, { key?: string; pending: ReturnType<typeof trackerCatalog> }>();
export async function sourceCatalog(runtime: Runtime, tracker: Tracker) {
  const projects = runtime.peekSnapshot()?.projects ?? await runtime.projects();
  const key = tracker.catalogKey;
  let entry = catalogs.get(tracker);
  if (!entry || entry.key !== key) {
    entry = { key, pending: trackerCatalog(tracker) };
    catalogs.set(tracker, entry);
    const clear = () => { if (catalogs.get(tracker) === entry) catalogs.delete(tracker); };
    void entry.pending.then(clear, clear);
  }
  const data = await entry.pending;
  if (tracker.catalogKey !== key) throw new Error('Catalog changed during the read. Refresh settings.');
  return { runtime: projects.map(({ id, title, workspaceRoot }) => ({ id, title, workspaceRoot })), tracker: data };
}
