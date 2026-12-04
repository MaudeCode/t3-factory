import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { DEFAULT_MONITORING_TIMEOUT_MINUTES, ticketStatuses } from './policy.ts';

const positive = z.number().positive();
const absolute = z.string().startsWith('/');
const loopback = (url: URL) => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
// A service origin: HTTPS, or HTTP on loopback only, without credentials or a path.
const origin = (name: string) => z.url().refine(value => { const u = new URL(value); return (u.protocol === 'https:' || (u.protocol === 'http:' && loopback(u))) && !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash; }, `Use a ${name} HTTPS origin, or loopback-only HTTP, without credentials or a path`);
const model = z.object({
  instanceId: z.string().min(1), model: z.string().min(1),
  options: z.array(z.object({ id: z.string(), value: z.union([z.string(), z.number(), z.boolean()]) }).strict()).default([]),
}).strict();
export type ModelSelection = z.infer<typeof model>;
const preset = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/), name: z.string().min(1), model,
  automatic: z.boolean().default(false), maxDifficulty: z.enum(['low', 'med', 'high']).default('high'), quotaWindowId: z.string().min(1).optional(),
}).strict();

function migrateLegacy(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value) || 'models' in value) return value;
  const { model: oldModel, fable, codex, manualModels, ...rest } = value as Record<string, unknown>;
  if (!oldModel) return value;
  const fallback = model.parse(oldModel);
  const preferred = z.object({ enabled: z.boolean(), model, quotaWindowId: z.string().default('seven_day_fable'), minRemainingPercent: z.number().min(0).max(100).default(5) }).strict().optional().parse(fable);
  const oldCodex = z.object({ sol: model, astra: model }).strict().optional().parse(codex);
  const manual = manualModels === undefined ? [
    { id: 'sol', name: 'Sol', model: oldCodex?.sol ?? { instanceId: 'codex', model: 'gpt-5.6-sol', options: [{ id: 'reasoningEffort', value: 'high' }] }, preferHard: false },
    { id: 'astra', name: 'Astra', model: oldCodex?.astra ?? { instanceId: 'codex', model: 'gpt-6-astra', options: [{ id: 'reasoningEffort', value: 'high' }] }, preferHard: true },
  ] : z.array(z.object({ id: z.string(), name: z.string(), model, preferHard: z.boolean().optional(), quotaWindowId: z.string().optional() }).strict()).parse(manualModels);
  return { ...rest, models: [
    ...(preferred ? [{ id: 'fable', name: 'Fable', model: preferred.model, preferHard: true, quotaWindowId: preferred.quotaWindowId }] : []),
    { id: 'opus', name: 'Opus', model: fallback, preferHard: false }, ...manual,
  ], routing: {
    automaticModel: preferred?.enabled ? 'fable' : 'opus', fallbackModel: preferred?.enabled ? 'opus' : null,
    discoveryModel: 'opus', fallbackAtRemainingPercent: preferred?.minRemainingPercent ?? 15,
  } };
}
type Path = (string | number)[];
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
// Before the tracker interface the file named Kanvil directly: a top-level `kanvil` block and per-project `kanvilId`,
// `kanvilWorkspaceId` and `inbox.kanvilId`. Each legacy key in a parsed file, with the key and value that replace it.
export function legacyTrackerKeys(value: unknown): [from: Path, to: Path, value: unknown][] {
  if (!isRecord(value)) return [];
  const moves: [Path, Path, unknown][] = [];
  const move = (at: Path, row: Record<string, unknown>, from: string, to: string, map = (v: unknown) => v) => { if (from in row && !(to in row)) moves.push([[...at, from], [...at, to], map(row[from])]); };
  move([], value, 'kanvil', 'tracker', v => isRecord(v) ? { kind: 'kanvil', ...v } : v);
  if (Array.isArray(value.projects)) value.projects.forEach((p, i) => {
    if (!isRecord(p)) return;
    move(['projects', i], p, 'kanvilId', 'trackerProjectId');
    move(['projects', i], p, 'kanvilWorkspaceId', 'trackerWorkspaceId');
    if (isRecord(p.inbox)) move(['projects', i, 'inbox'], p.inbox, 'kanvilId', 'trackerProjectId');
  });
  return moves;
}
// An existing file keeps loading: its legacy keys read as the tracker keys that replace them.
function migrateTracker(value: unknown): unknown {
  const moves = legacyTrackerKeys(value);
  if (!moves.length) return value;
  const copy = structuredClone(value);
  const at = (path: Path) => path.reduce<any>((row, key) => row[key], copy);
  for (const [from, to, moved] of moves) { delete at(from.slice(0, -1))[from.at(-1)!]; at(to.slice(0, -1))[to.at(-1)!] = moved; }
  return copy;
}
// A Cowtail urgency for one event type; off posts nothing.
const delivery = (urgency: 'whenever' | 'today') => z.enum(['off', 'whenever', 'today', 'now']).default(urgency);
const budget = z.object({ reservePercent: z.number().min(0).max(100), minRemainingPercent: z.number().min(0).max(100).default(0) }).strict();
export const configSchema = z.preprocess(input => {
  const value = migrateTracker(migrateLegacy(input));
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('routing' in value)) return value;
  const { routing, models, quota, ...rest } = value as Record<string, unknown>;
  const oldRouting = z.object({ automaticModel: z.string(), fallbackModel: z.string().nullable(), discoveryModel: z.string(), fallbackAtRemainingPercent: z.number().min(0).max(100) }).strict().parse(routing);
  const oldQuota = z.object({ maxAgeSeconds: positive, fiveHourReservePercent: z.number().min(0).max(100), weeklyReservePercent: z.number().min(0).max(100) }).strict().parse(quota);
  const oldModels = z.array(z.object({ id: z.string(), name: z.string(), model, preferHard: z.boolean().optional(), quotaWindowId: z.string().optional(), automatic: z.boolean().optional(), maxDifficulty: z.enum(['low', 'med', 'high']).optional() }).strict()).parse(models);
  return { ...rest, models: oldModels.map(({ preferHard, ...p }) => ({ ...p, automatic: p.automatic ?? true, maxDifficulty: p.maxDifficulty ?? 'high' })), quota: {
    maxAgeSeconds: oldQuota.maxAgeSeconds,
    claude: {
      fiveHour: { reservePercent: oldQuota.fiveHourReservePercent, minRemainingPercent: 0 },
      weekly: { reservePercent: oldQuota.weeklyReservePercent, minRemainingPercent: 0 },
      fable: { reservePercent: 0, minRemainingPercent: oldRouting.fallbackAtRemainingPercent },
    },
    codex: { weekly: { reservePercent: oldQuota.weeklyReservePercent, minRemainingPercent: 0 } },
  } };
}, z.object({
  enabled: z.boolean(), pollSeconds: positive.min(15), idleMinutes: positive,
  // What the owner queued (runs waiting for a slot, chains, Epic runs) starts only while this is on. A hold keeps it queued.
  queue: z.object({ enabled: z.boolean().default(true) }).strict().prefault({}),
  // One-shot timers for `enabled` and `queue.enabled`: each sets both switches once at its time, then clears itself.
  // `offAtReset` names the provider whose weekly reset `offAt` was taken from, so a reset that comes early also turns them off.
  schedule: z.object({
    onAt: z.iso.datetime({ offset: true }).nullable().default(null), offAt: z.iso.datetime({ offset: true }).nullable().default(null),
    offAtReset: z.enum(['claude', 'codex']).nullable().default(null),
  }).strict().prefault({}),
  manualPrelaunchSeconds: positive.max(2_147_483).default(60),
  maxWaitingPRs: z.number().int().positive().nullable(),
  // Automatic scheduling leaves members of an Epic alone until that Epic starts.
  holdEpicTicketsUntilStarted: z.boolean().default(false),
  // Dispatch admission floor for the target repository's filesystem; 0 disables it.
  minFreeSpaceBytes: z.number().int().min(0).default(1_073_741_824),
  concurrency: z.object({ claude: z.number().int().min(0).default(1), codex: z.number().int().min(0).default(1) }).strict().default({ claude: 1, codex: 1 }),
  models: z.array(preset).min(1),
  launchWindowMinutes: positive.default(30),
  monitoringTimeoutMinutes: positive.default(DEFAULT_MONITORING_TIMEOUT_MINUTES),
  runtimeMode: z.enum(['full-access', 'auto', 'auto-accept-edits']),
  stateDir: absolute,
  t3: z.object({ url: z.url(), credentialFile: absolute, milestones: z.boolean().optional(), autonomousThreadIds: z.array(z.string().min(1)).optional() }).strict(),
  // The ticket tracker; `kind` picks the implementation (src/trackers.ts). Kanvil is the only one.
  // Accept and discard the retired readiness-label setting in existing installations.
  tracker: z.object({ kind: z.literal('kanvil'), url: origin('Kanvil'), workspaceId: z.string().min(1), readyLabel: z.string().optional() }).strict().transform(({ readyLabel, ...config }) => config),
  // Phone notifications; COWTAIL_TOKEN in the factory .env holds the source's token.
  // Each Factory event type's Cowtail urgency, or off.
  cowtail: z.object({
    url: origin('Cowtail'),
    events: z.object({ needsYou: delivery('today'), failed: delivery('today'), quotaHold: delivery('today'), noPr: delivery('today'), finished: delivery('whenever') }).strict().prefault({}),
  }).strict().optional(),
  quota: z.object({
    maxAgeSeconds: positive,
    claude: z.object({ fiveHour: budget, weekly: budget, fable: budget }).strict(),
    codex: z.object({ weekly: budget }).strict(),
  }).strict(),
  discovery: z.object({ promptFile: absolute, emptyCooldownHours: positive }).strict(),
  // Reviews have their own switch so pausing ticket automation does not stop release reviews.
  upstream: z.object({ enabled: z.boolean().default(false), promptFile: absolute, checkMinutes: positive.default(360) }).strict().optional(),
  // Untrusted intake: a read-only, network-less model run whose JSON output factory code applies.
  // Its own switch, like upstream reviews; each project names its inbox.
  // Repairs of a watched workflow's failed run on a project's base branch; their own switch, like upstream reviews.
  // `checkMinutes` is the slow read for runs the scheduler has no reason to expect; an unfinished run is read on every pass.
  // The section needs nothing in the file: its prompt defaults to the one beside this code, so the settings page alone sets repairs up.
  repair: z.object({ enabled: z.boolean().default(false), promptFile: absolute.default(fileURLToPath(new URL('../prompts/repair.md', import.meta.url))), cooldownMinutes: positive.default(60), checkMinutes: positive.default(30) }).strict().prefault({}),
  // Runs the owner starts from a ticket held back by earlier work; like repairs, the prompt defaults to the one beside this code.
  reconcile: z.object({ promptFile: absolute.default(fileURLToPath(new URL('../prompts/reconcile.md', import.meta.url))) }).strict().prefault({}),
  triage: z.object({ enabled: z.boolean().default(false), concurrency: z.number().int().positive().default(3), quotaReservePercent: z.number().positive().max(100).default(5), promptFile: absolute }).strict().optional(),
  factorySkill: absolute,
  projects: z.array(z.object({
    name: z.string().min(1), enabled: z.boolean(), key: z.string().regex(/^[A-Z0-9]+$/),
    trackerProjectId: z.string().min(1), trackerWorkspaceId: z.string().min(1).optional(), t3Id: z.string().min(1), repoPath: absolute,
    githubRepo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), baseBranch: z.string().min(1),
    readyStatuses: z.array(z.enum(ticketStatuses).transform((value): string => value)).min(1), doneStatuses: z.array(z.enum(ticketStatuses).transform((value): string => value)).min(1),
    // Priority tiers, highest first. A bare label is a tier of one; labels in one tier share a rank and urgency orders them.
    priorityLabels: z.array(z.union([z.string().trim().min(1).transform(label => [label]), z.array(z.string().trim().min(1)).min(1)]))
      .transform((tiers): string[][] => tiers).refine(tiers => { const labels = tiers.flat(); return new Set(labels).size === labels.length; }, 'Priority labels must be unique').default([]),
    // Most runs at once for this project's tickets carrying a label, e.g. ones that each boot a simulator.
    labelLimits: z.record(z.string().trim().min(1), z.union([
      z.number().int().min(0),
      z.object({ limit: z.number().int().min(0), mode: z.enum(['full', 'running']) }).strict(),
    ])).default({}),
    discoveryPromptFile: absolute.optional(),
    // Workflow files (for example ci.yml) whose failed runs on baseBranch start a repair; none means not watched.
    repairWorkflows: z.array(z.string().trim().min(1)).refine(files => new Set(files).size === files.length, 'Workflows must be unique').default([]),
    repairPromptFile: absolute.optional(),
    // Allowed native scopes, for example the triage output's scope allowlist.
    scopes: z.array(z.string().trim().min(1)).refine(scopes => new Set(scopes).size === scopes.length, 'Scopes must be unique').optional(),
    // A tracker project of untrusted reports about this project; triage targets this project and its repository.
    // Promotion: at most `maxPromotionsPerDay` reports per rolling 24 hours (null or absent is unlimited, 0 pauses);
    // `sensitivePaths` globs replace the built-in list of paths whose change needs the owner. `intakeHold` is the holdReason the
    // intake puts on every report; promotion ignores exactly that one, and any other hold stops it.
    inbox: z.object({
      trackerProjectId: z.string().min(1), label: z.string().trim().min(1).default('intake'),
      maxPromotionsPerDay: z.number().int().min(0).nullable().optional(), sensitivePaths: z.array(z.string().trim().min(1)).optional(),
      intakeHold: z.string().trim().min(1).optional(),
    }).strict().optional(),
    upstreams: z.array(z.object({
      // GitHub names are case-insensitive, so the lowercase name is the repository's identity everywhere.
      name: z.string().min(1), repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).transform(repo => repo.toLowerCase()),
      prereleases: z.boolean().default(false), firstBase: z.string().min(1),
      // Overrides upstream.checkMinutes for a repository that publishes too often to review on every release.
      checkMinutes: positive.optional(),
    }).strict()).default([]),
  }).strict()).min(1),
}).strict().superRefine((c, ctx) => {
  // Both settings turn notifications on, neither leaves them off; one alone is a mistake.
  if (!!c.cowtail !== !!process.env.COWTAIL_TOKEN?.trim()) ctx.addIssue({ code: 'custom', path: ['cowtail'], message: c.cowtail ? 'cowtail.url needs COWTAIL_TOKEN in the factory .env' : 'COWTAIL_TOKEN needs cowtail.url in config.jsonc' });
  if (c.schedule.offAtReset && !c.schedule.offAt) ctx.addIssue({ code: 'custom', path: ['schedule', 'offAt'], message: 'A weekly reset needs its time in offAt' });
  const ids = c.models.map(p => p.id);
  if (new Set(ids).size !== ids.length || ids.includes('auto')) {
    ctx.addIssue({ code: 'custom', path: ['models'], message: 'Model IDs must be unique and cannot be auto' });
  }
  for (const key of ['trackerProjectId', 't3Id', 'key'] as const) {
    if (new Set(c.projects.map(p => p[key])).size !== c.projects.length) ctx.addIssue({ code: 'custom', message: `Duplicate project ${key}` });
  }
  const upstreams = c.projects.flatMap(p => p.upstreams.map(u => u.repo));
  if (new Set(upstreams).size !== upstreams.length) ctx.addIssue({ code: 'custom', message: 'Each upstream repository can be watched by only one project' });
  if (upstreams.length && !c.upstream) ctx.addIssue({ code: 'custom', path: ['upstream'], message: 'Watched upstreams need upstream.promptFile' });
  // Inbox tickets are never dispatched: an inbox cannot be a delivery project, and feeds exactly one project.
  const inboxIds = c.projects.flatMap(p => p.inbox ? [p.inbox.trackerProjectId] : []);
  c.projects.forEach((p, i) => {
    if (!p.inbox) return;
    if (c.projects.some(other => other.trackerProjectId === p.inbox!.trackerProjectId)) ctx.addIssue({ code: 'custom', path: ['projects', i, 'inbox', 'trackerProjectId'], message: 'An inbox project cannot also be a delivery project' });
    if (!p.scopes?.length) ctx.addIssue({ code: 'custom', path: ['projects', i, 'scopes'], message: 'A project with an inbox needs scopes' });
  });
  if (new Set(inboxIds).size !== inboxIds.length) ctx.addIssue({ code: 'custom', message: 'Each inbox can feed only one project' });
  if (inboxIds.length && !c.triage) ctx.addIssue({ code: 'custom', path: ['triage'], message: 'Inboxes need triage.promptFile' });
  const u = new URL(c.t3.url);
  if (!['http:', 'https:'].includes(u.protocol) || !loopback(u)) {
    ctx.addIssue({ code: 'custom', message: 'T3 must be a loopback HTTP(S) endpoint on this Mac' });
  }
}));
export type Config = z.infer<typeof configSchema>;
export type Project = Config['projects'][number];
export type ModelPreset = Config['models'][number];
export function configuredModel(c: Pick<Config, 'models'>, id: string): ModelPreset {
  const selected = c.models.find(p => p.id === id);
  if (!selected) throw new Error(`Model ${id} is not configured`);
  return selected;
}
export const defaultConfigPath = resolve(homedir(), '.config/t3-factory/config.jsonc');
export function loadConfig(path = process.env.T3_FACTORY_CONFIG ?? defaultConfigPath): Config {
  const errors: ParseError[] = [];
  const data = parse(readFileSync(path, 'utf8'), errors, { allowTrailingComma: true });
  if (errors.length) throw new Error(`Invalid JSONC: ${errors.map(e => `${printParseErrorCode(e.error)} at ${e.offset}`).join(', ')}`);
  return configSchema.parse(data);
}

// Thresholds a manual start may skip. `true` skips all of them; a list skips only those named.
export const overridableLimits = ['idle', 'reserve', 'labels', 'providers'] as const;
export type OverridableLimit = typeof overridableLimits[number];
export const overrideLimitsSchema = z.union([z.boolean(), z.array(z.enum(overridableLimits))]);
export type OverrideLimits = z.infer<typeof overrideLimitsSchema>;
// Manual provider routing is limited to the two supported Factory drivers.
export const dispatchProviderSchema = z.enum(['codex', 'claudeAgent']);
export type DispatchProvider = z.infer<typeof dispatchProviderSchema>;
