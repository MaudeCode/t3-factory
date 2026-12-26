import { COWTAIL_DELIVERY, DIFFICULTIES, githubRepoPattern, optionValues, OVERRIDES, PROVIDERS, TICKET_STATUSES } from '../web/lib/format.js';
import { readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { DEFAULT_MONITORING_TIMEOUT_MINUTES } from './runtime.ts';
import { migrateConfigKeys } from './config-migration.ts';
import { configPath } from './names.ts';

const positive = z.number().positive();
const absolute = z.string().startsWith('/');
const pattern = z.string().min(1).refine(source => { try { new RegExp(source); return true; } catch { return false; } }, 'Invalid regular expression');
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
  automatic: z.boolean().default(false), maxDifficulty: z.enum(optionValues(DIFFICULTIES)).default('high'), quotaWindowId: z.string().min(1).optional(),
}).strict();

export type ProviderDriver = typeof PROVIDERS[number]['driver'];
export type ProviderConfigKey = typeof PROVIDERS[number]['concurrency'];
export const SUPPORTED_DRIVERS = PROVIDERS.map(p => p.driver);
export function providerMeta(driver: string) { return PROVIDERS.find(p => p.driver === driver); }
export function providerKey(driver: string): ProviderConfigKey { return providerMeta(driver)?.concurrency ?? 'claude'; }
export function providerDisplayName(driver: string): string { return providerMeta(driver)?.name ?? driver; }

const delivery = (urgency: 'whenever' | 'today' | 'now') => z.enum(optionValues(COWTAIL_DELIVERY)).default(urgency);
const budget = z.object({ reservePercent: z.number().min(0).max(100), minRemainingPercent: z.number().min(0).max(100).default(0) }).strict();
const antigravityBudget = z.object({ reservePercent: z.number().min(0).max(100).default(50), minRemainingPercent: z.number().min(0).max(100).default(10) }).strict().prefault({});
export const configSchema = z.preprocess(migrateConfigKeys, z.object({
  enabled: z.boolean(), pollSeconds: positive.min(15), idleMinutes: positive,
  // What the owner queued (runs waiting for a slot, chains, Epic runs) starts only while this is on. A hold keeps it queued.
  queue: z.object({ enabled: z.boolean().default(true) }).strict().prefault({}),
  // One-shot timers for `enabled` and `queue.enabled`: each sets both switches once at its time, then clears itself.
  // `offAtReset` names the provider whose weekly reset `offAt` was taken from, so a reset that comes early also turns them off.
  schedule: z.object({
    onAt: z.iso.datetime({ offset: true }).nullable().default(null), offAt: z.iso.datetime({ offset: true }).nullable().default(null),
    offAtReset: z.enum(PROVIDERS.map(p => p.concurrency)).nullable().default(null),
  }).strict().prefault({}),
  manualPrelaunchSeconds: positive.max(2_147_483).default(60),
  maxWaitingPRs: z.number().int().positive().nullable(),
  maxValidating: z.number().int().positive().nullable().default(null),
  // Automatic scheduling leaves members of an Epic alone until that Epic starts.
  holdEpicTicketsUntilStarted: z.boolean().default(false),
  // Dispatch admission floor for the target repository's filesystem; 0 disables it.
  minFreeSpaceBytes: z.number().int().min(0).default(1_073_741_824),
  concurrency: z.object({ claude: z.number().int().min(0).default(1), codex: z.number().int().min(0).default(1), antigravity: z.number().int().min(0).default(1) }).strict().prefault({}),
  models: z.array(preset).min(1),
  launchWindowMinutes: positive.default(30),
  monitoringTimeoutMinutes: positive.default(DEFAULT_MONITORING_TIMEOUT_MINUTES),
  runtimeMode: z.enum(['full-access', 'auto', 'auto-accept-edits']),
  stateDir: absolute,
  runtime: z.object({ kind: z.literal('t3'), url: z.url(), credentialFile: absolute, milestones: z.boolean().optional(), autonomousThreadIds: z.array(z.string().min(1)).optional() }).strict(),
  // The ticket tracker; `kind` picks the implementation (src/trackers.ts). Kanvil is the only one.
  // Accept and discard the retired readiness-label setting in existing installations.
  tracker: z.object({ kind: z.literal('kanvil'), url: origin('Kanvil'), workspaceId: z.string().min(1), readyLabel: z.string().optional() }).strict().transform(({ readyLabel, ...config }) => config),
  // Phone notifications; COWTAIL_TOKEN in the Forge .env holds the source's token.
  // Each Forge event type's Cowtail urgency, or off.
  cowtail: z.object({
    url: origin('Cowtail'),
    events: z.object({ needsYou: delivery('today'), failed: delivery('today'), providerAuth: delivery('now'), quotaHold: delivery('today'), noPr: delivery('today'), finished: delivery('whenever'), intake: delivery('whenever'), intakeProblems: delivery('today'), intakePromoted: delivery('whenever'), intakeHeld: delivery('today'), intakeNeedsYou: delivery('today') }).strict().prefault({}),
  }).strict().optional(),
  quota: z.object({
    maxAgeSeconds: positive,
    claude: z.object({ fiveHour: budget, weekly: budget, fable: budget }).strict(),
    codex: z.object({ weekly: budget }).strict(),
    antigravity: z.object({ fiveHour: antigravityBudget, weekly: antigravityBudget }).strict().prefault({}),
  }).strict(),
  discovery: z.object({ promptFile: absolute, emptyCooldownHours: positive }).strict(),
  // Reviews have their own switch so pausing ticket automation does not stop release reviews.
  upstream: z.object({ enabled: z.boolean().default(false), promptFile: absolute, checkMinutes: positive.default(360) }).strict().optional(),
  // Untrusted intake: a read-only, network-less model run whose JSON output Forge code applies.
  // Its own switch, like upstream reviews; each project names its inbox.
  // Repairs of a watched workflow's failed run on a project's base branch; their own switch, like upstream reviews.
  // `checkMinutes` is the slow read for runs the scheduler has no reason to expect; an unfinished run is read on every pass.
  // The section needs nothing in the file: its prompt defaults to the one beside this code, so the settings page alone sets repairs up.
  repair: z.object({ enabled: z.boolean().default(false), promptFile: absolute.default(fileURLToPath(new URL('../prompts/repair.md', import.meta.url))), cooldownMinutes: positive.default(60), checkMinutes: positive.default(30) }).strict().prefault({}),
  // Runs the owner starts from a ticket held back by earlier work; like repairs, the prompt defaults to the one beside this code.
  reconcile: z.object({ promptFile: absolute.default(fileURLToPath(new URL('../prompts/reconcile.md', import.meta.url))) }).strict().prefault({}),
  triage: z.object({ enabled: z.boolean().default(false), concurrency: z.number().int().positive().default(3), quotaReservePercent: z.number().positive().max(100).default(5), providers: z.array(z.enum(SUPPORTED_DRIVERS)).min(1).max(SUPPORTED_DRIVERS.length).refine(list => new Set(list).size === list.length, 'Choose each triage provider once').optional(), promptFile: absolute.default(fileURLToPath(new URL('../prompts/inbox-triage.md', import.meta.url))) }).strict().optional(),
  factorySkill: absolute,
  projects: z.array(z.object({
    name: z.string().min(1), enabled: z.boolean(), key: z.string().regex(/^[A-Z0-9]+$/),
    trackerProjectId: z.string().min(1), trackerWorkspaceId: z.string().min(1).optional(), runtimeProjectId: z.string().min(1), repoPath: absolute,
    githubRepo: z.string().regex(githubRepoPattern), baseBranch: z.string().min(1),
    readyStatuses: z.array(z.enum(optionValues(TICKET_STATUSES)).transform((value): string => value)).min(1), doneStatuses: z.array(z.enum(optionValues(TICKET_STATUSES)).transform((value): string => value)).min(1),
    // Priority tiers, highest first. A bare label is a tier of one; labels in one tier share a rank and urgency orders them.
    priorityLabels: z.array(z.union([z.string().trim().min(1).transform(label => [label]), z.array(z.string().trim().min(1)).min(1)]))
      .transform((tiers): string[][] => tiers).refine(tiers => { const labels = tiers.flat(); return new Set(labels).size === labels.length; }, 'Priority labels must be unique').default([]),
    // Most runs at once for this project's tickets carrying a label, e.g. ones that each boot a simulator.
    labelLimits: z.record(z.string().trim().min(1), z.union([
      z.number().int().min(0),
      z.object({ limit: z.number().int().min(0), mode: z.enum(['full', 'running']) }).strict(),
    ])).default({}),
    discoveryPromptFile: absolute.optional(),
    // Automatic runs follow the skill's phone and device validation, as manual runs do, instead of agent-only visual validation.
    phoneValidation: z.boolean().default(false),
    // Workflow files (for example ci.yml) whose failed runs on baseBranch start a repair; none means not watched.
    repairWorkflows: z.array(z.string().trim().min(1)).refine(files => new Set(files).size === files.length, 'Workflows must be unique').default([]),
    repairPromptFile: absolute.optional(),
    // Allowed native scopes, for example the triage output's scope allowlist.
    scopes: z.array(z.string().trim().min(1)).refine(scopes => new Set(scopes).size === scopes.length, 'Scopes must be unique').optional(),
    // A tracker project of untrusted reports about this project; triage targets this project and its repository.
    // Promotion: at most `maxPromotionsPerDay` reports per rolling 24 hours (null or absent is unlimited, 0 pauses);
    // `intakeHold` is the holdReason the intake puts on every report; promotion ignores exactly that one, and any other hold stops it.
    // `reproUrls` lets a checked reproduction URL from the report reach the promoted ticket; off unless enabled.
    inbox: z.object({
      trackerProjectId: z.string().min(1), label: z.string().trim().min(1).default('intake'),
      maxPromotionsPerDay: z.number().int().min(0).nullable().optional(),
      // Accept and discard the retired sensitive-path list: whether a change needs a person is the delivery run's call.
      sensitivePaths: z.array(z.string()).optional(),
      reproUrls: z.object({
        enabled: z.boolean().default(false), minDomainAgeDays: z.number().int().min(0).default(180),
      }).strict().optional(),
      feedbackOutcomes: z.boolean().optional(),
      intakeHold: z.string().trim().min(1).optional(),
    }).strict().transform(({ sensitivePaths, ...inbox }) => inbox).optional(),
    // Regular expressions that mark a run's shell command as this project's tests or build in its time report, ahead of the built-in table.
    timing: z.object({ test: z.array(pattern).optional(), build: z.array(pattern).optional() }).strict().optional(),
    upstreams: z.array(z.object({
      // GitHub names are case-insensitive, so the lowercase name is the repository's identity everywhere.
      name: z.string().min(1), repo: z.string().regex(githubRepoPattern).transform(repo => repo.toLowerCase()),
      prereleases: z.boolean().default(false), firstBase: z.string().min(1),
      // Overrides upstream.checkMinutes for a repository that publishes too often to review on every release.
      checkMinutes: positive.optional(),
    }).strict()).default([]),
  }).strict()).min(1),
}).strict().superRefine((c, ctx) => {
  // Both settings turn notifications on, neither leaves them off; one alone is a mistake.
  if (!!c.cowtail !== !!process.env.COWTAIL_TOKEN?.trim()) ctx.addIssue({ code: 'custom', path: ['cowtail'], message: c.cowtail ? 'cowtail.url needs COWTAIL_TOKEN in the Forge .env' : 'COWTAIL_TOKEN needs cowtail.url in config.jsonc' });
  if (c.schedule.offAtReset && !c.schedule.offAt) ctx.addIssue({ code: 'custom', path: ['schedule', 'offAt'], message: 'A weekly reset needs its time in offAt' });
  const ids = c.models.map(p => p.id);
  if (new Set(ids).size !== ids.length || ids.includes('auto')) {
    ctx.addIssue({ code: 'custom', path: ['models'], message: 'Model IDs must be unique and cannot be auto' });
  }
  for (const key of ['trackerProjectId', 'runtimeProjectId', 'key'] as const) {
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
  if (inboxIds.length && !c.triage) ctx.addIssue({ code: 'custom', path: ['triage'], message: 'Inboxes need a triage section' });
  const u = new URL(c.runtime.url);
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
// Refuses malformed JSONC, which the parser otherwise reads as far as it can.
export function parseJsonc(text: string): unknown {
  const errors: ParseError[] = [];
  const data = parse(text, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error(`Invalid JSONC: ${errors.map(e => `${printParseErrorCode(e.error)} at ${e.offset}`).join(', ')}`);
  return data;
}
export const loadConfig = (path = configPath()): Config => configSchema.parse(parseJsonc(readFileSync(path, 'utf8')));

// Thresholds a manual start may skip. `true` skips all of them; a list skips only those named.
export const overridableLimits = optionValues(OVERRIDES);
export type OverridableLimit = typeof overridableLimits[number];
export const overrideLimitsSchema = z.union([z.boolean(), z.array(z.enum(overridableLimits))]);
export type OverrideLimits = z.infer<typeof overrideLimitsSchema>;
// Manual provider routing is limited to the supported Forge drivers.
export const dispatchProviderSchema = z.enum(SUPPORTED_DRIVERS);
export type DispatchProvider = z.infer<typeof dispatchProviderSchema>;

/** One validated reading per process. Watch the directory so atomic file replacement is visible too. */
export class ConfigCache {
  readonly path: string;
  private watcher?: FSWatcher;
  private stamp?: string;
  private snapshot?: { config: Config; serialized: string; version: number };

  constructor(path: string) { this.path = path; }

  read(verify = false) {
    if (!verify && this.watcher && this.stamp && this.snapshot) return this.snapshot;
    // A failed stat or parse must leave the cache invalid until the file is repaired.
    const previous = this.stamp;
    this.invalidate();
    const { ino, mtimeMs, ctimeMs, size } = statSync(this.path);
    const stamp = `${ino}:${mtimeMs}:${ctimeMs}:${size}`;
    if (!this.snapshot || previous !== stamp) {
      const config = loadConfig(this.path), serialized = JSON.stringify(config);
      if (!this.snapshot || this.snapshot.serialized !== serialized) {
        this.snapshot = { config, serialized, version: (this.snapshot?.version ?? 0) + 1 };
      }
    }
    this.stamp = stamp;
    return this.snapshot;
  }

  invalidate() { this.stamp = undefined; }

  watchChanges(changed?: () => void) {
    this.close();
    const name = basename(this.path);
    const watcher = watch(dirname(this.path), { persistent: false }, (_, file) => {
      if (file && file !== name) return;
      this.invalidate();
      changed?.();
    });
    this.watcher = watcher;
    watcher.on('error', () => { this.close(); changed?.(); });
    // Cover edits between startup's first read and watcher attachment.
    this.read(true);
  }

  close() { this.watcher?.close(); this.watcher = undefined; }
}
