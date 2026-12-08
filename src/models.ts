import { z } from 'zod';
import type { Runtime, RuntimeProvider as Provider } from './runtime.ts';
import { configuredModel, providerDisplayName, SUPPORTED_DRIVERS, type Config } from './config.ts';
import { providerQuotaSnapshot, quotaDecision, reserveAt } from './policy.ts';
import type { Reservations } from './store.ts';

type ModelConfig = Pick<Config, 'models' | 'quota'>;
type Consumed = Pick<Reservations, 'lastCreatedAt'>;
type ModelRuntime = Pick<Runtime, 'providers' | 'provider' | 'peekProvider' | 'retainedQuota' | 'onQuota'>;
class QuotaRefreshError extends Error {}

function validateProvider(preset: ReturnType<typeof configuredModel>, provider: Provider) {
  const name = providerDisplayName(provider.driver);
  if (!(SUPPORTED_DRIVERS as readonly string[]).includes(provider.driver) || !provider.enabled || !provider.installed || provider.status !== 'ready') throw new Error(`Configured ${name} provider is not ready in T3`);
  if (!provider.models.some(m => m.slug === preset.model.model || m.aliases?.includes(preset.model.model))) throw new Error(`T3 does not advertise model ${preset.model.model}`);
  return name;
}

// One evaluator serves network reads and the synchronous reservation boundary.
// `reservations` are the dispatches on the preset's instance: a reading taken before the newest one is stale.
export function modelQuota(c: ModelConfig, reservations: Consumed, id: string, provider: Provider, manual: boolean, requireFreshAfter?: number, reservationPercent = 0) {
  const preset = configuredModel(c, id);
  const consumedAfter = reservations.lastCreatedAt ?? 0;
  const name = validateProvider(preset, provider);
  const limits = provider.usageLimits;
  if (!limits || limits.unavailable) throw new QuotaRefreshError(`T3 could not read ${name} subscription quota`);
  const now = Date.now(), checked = Date.parse(limits.checkedAt);
  if (!Number.isFinite(checked) || checked <= consumedAfter || checked > now + 60_000 || now - checked > c.quota.maxAgeSeconds * 1000 || (requireFreshAfter !== undefined && checked < requireFreshAfter - 1000)) throw new QuotaRefreshError(`${name} quota snapshot is stale`);
  let windows: { name: string; remaining: number; reserved: number; resetsAt: string }[];
  let specificRemaining: number | null = null;
  let specificRequired = 0;
  if (provider.driver === 'codex') {
    windows = z.array(z.object({ id: z.string(), usedPercent: z.number().min(0).max(100), windowDurationMins: z.number().positive(), resetsAt: z.iso.datetime({ offset: true }).optional() })).min(1).parse(limits.windows).map(w => {
      const reset = w.resetsAt ?? (w.usedPercent === 0 ? new Date(now + w.windowDurationMins * 60_000).toISOString() : '');
      if (!Number.isFinite(Date.parse(reset)) || Date.parse(reset) <= now || Date.parse(reset) > now + w.windowDurationMins * 60_000 + 60_000) throw new Error('Invalid or expired Codex quota window; refresh required');
      const rule = w.windowDurationMins === 10080 ? c.quota.codex.weekly : { reservePercent: 0, minRemainingPercent: 0 };
      const start = manual || w.windowDurationMins !== 10080 ? 0 : rule.reservePercent;
      return { name: w.windowDurationMins === 10080 ? 'weekly' : w.windowDurationMins === 300 ? 'fiveHour' : w.id, remaining: 100 - w.usedPercent, reserved: Math.max(reserveAt(start, Date.parse(reset), w.windowDurationMins * 60_000, now), manual ? 0 : rule.minRemainingPercent), resetsAt: reset };
    });
  } else if (provider.driver === 'antigravity') {
    const matched = provider.models.find(m => m.slug === preset.model.model || m.aliases?.includes(preset.model.model));
    const slug = (matched?.slug ?? preset.model.model).toLowerCase();
    const thirdParty = slug.startsWith('claude-') ? 'claude' : slug.startsWith('gpt-') ? 'gpt' : null;
    const pick = (ids: string[], minutes: number, label: 'fiveHour' | 'weekly', required: boolean) => {
      const found = limits.windows.filter(w => ids.includes(w.id));
      if (found.length > 1) throw new Error(`Antigravity ${label} quota window is ambiguous; refresh required`);
      if (!found.length) {
        if (required) throw new Error(`Antigravity ${label} quota window is missing; refresh required`);
        return undefined;
      }
      const w = z.object({ usedPercent: z.number().min(0).max(100), windowDurationMins: z.literal(minutes), resetsAt: z.iso.datetime({ offset: true }).optional() }).parse(found[0]);
      const reset = w.resetsAt ?? (w.usedPercent === 0 ? new Date(now + minutes * 60_000).toISOString() : '');
      if (!Number.isFinite(Date.parse(reset)) || Date.parse(reset) <= now || Date.parse(reset) > now + minutes * 60_000 + 60_000) throw new Error(`Invalid or expired Antigravity ${label} quota window; refresh required`);
      const rule = c.quota.antigravity[label];
      return { name: label, remaining: 100 - w.usedPercent, reserved: Math.max(reserveAt(rule.reservePercent, Date.parse(reset), minutes * 60_000, now), rule.minRemainingPercent), resetsAt: reset };
    };
    const fiveHour = pick(thirdParty ? ['3p-5h'] : ['gemini-5h'], 300, 'fiveHour', false);
    const weekly = pick(thirdParty ? ['3p-weekly', `${thirdParty}-weekly`] : ['gemini-weekly'], 10080, 'weekly', true)!;
    windows = [...fiveHour ? [fiveHour] : [], weekly];
  } else {
    if (preset.quotaWindowId) {
      const found = limits.windows.filter(w => w.id === preset.quotaWindowId);
      if (found.length !== 1) throw new Error('Model allowance is missing or ambiguous; refresh required');
      const w = z.object({ usedPercent: z.number().min(0).max(100), windowDurationMins: z.literal(10080), resetsAt: z.iso.datetime({ offset: true }).optional() }).parse(found[0]);
      const reset = w.resetsAt ? Date.parse(w.resetsAt) : w.usedPercent === 0 ? now + 7 * 86_400_000 : NaN;
      if (!Number.isFinite(reset) || reset <= now || reset > now + 7 * 86_400_000 + 60_000) throw new Error('Invalid or expired model allowance; refresh required');
      specificRemaining = 100 - w.usedPercent;
      const rule = c.quota.claude.fable;
      specificRequired = Math.max(reserveAt(rule.reservePercent, reset, 10080 * 60_000, now), rule.minRemainingPercent);
    }
    windows = quotaDecision(providerQuotaSnapshot(limits.checkedAt, limits.windows), { maxAgeSeconds: c.quota.maxAgeSeconds, fiveHourReservePercent: c.quota.claude.fiveHour.reservePercent, weeklyReservePercent: c.quota.claude.weekly.reservePercent }, now, specificRemaining !== null).windows.map(w => ({ ...w, reserved: specificRemaining !== null && w.name === 'weekly' ? 0 : Math.max(w.reserved, c.quota.claude[w.name === 'fiveHour' ? 'fiveHour' : 'weekly'].minRemainingPercent) }));
  }
  // Report the model allowance for display even when another preset on this provider was routed.
  let displayedRemaining = specificRemaining;
  if (displayedRemaining === null && provider.driver === 'claudeAgent') {
    for (const id of new Set(c.models.filter(p => p.model.instanceId === preset.model.instanceId && p.quotaWindowId).map(p => p.quotaWindowId!))) {
      const found = limits.windows.filter(w => w.id === id);
      const used = found.length === 1 ? Number((found[0] as { usedPercent?: unknown }).usedPercent) : NaN;
      if (used >= 0 && used <= 100) { displayedRemaining = 100 - used; break; }
    }
  }
  return {
    provider: name, driver: provider.driver, hasAllowance: windows.every(w => (specificRemaining !== null && w.name === 'weekly') || w.remaining > 0) && (specificRemaining === null || specificRemaining > 0), allowed: windows.every(w => (specificRemaining !== null && w.name === 'weekly') || w.remaining > w.reserved + reservationPercent) && (specificRemaining === null || specificRemaining > specificRequired + reservationPercent),
    capturedAt: limits.checkedAt, windows,
    weeklyReserveApplied: provider.driver === 'codex' ? !manual : specificRemaining === null,
    factoryRouting: { model: preset.model, modelId: preset.id, reason: `Assigned model: ${preset.name}`, fableRemainingPercent: displayedRemaining },
  };
}


// A stale or failed reading falls back to the newest retained reading of the same account, judged by the
// same checks: it never authorizes a start once expired, before a reservation, or exhausted. Only a
// failed probe is replaced; an authoritative unavailable reason, a not-ready provider or another account is not.
function retainedModelQuota(t3: ModelRuntime, c: ModelConfig, reservations: Consumed, id: string, provider: Provider, manual: boolean, reservationPercent = 0) {
  const unavailable = provider.usageLimits?.unavailable as { reason?: unknown } | undefined, kept = t3.retainedQuota?.(provider);
  if (!kept || unavailable && unavailable.reason !== 'probeFailed') return;
  const snapshot = { ...provider, usageLimits: kept.usageLimits };
  try { return { quota: { ...modelQuota(c, reservations, id, snapshot, manual, undefined, reservationPercent), retained: true as const }, snapshot }; }
  catch { return; }
}

export function liveModelQuota(t3: ModelRuntime, c: ModelConfig, reservations: Consumed, id: string, manual = false) {
  if (!t3.provider) return;
  const preset = configuredModel(c, id), provider = t3.peekProvider?.(preset.model.instanceId);
  if (!provider) return;
  // The caller supplies the reservations its preparation must account for. Native usage
  // updates are reevaluated synchronously immediately before reservation.
  try { return modelQuota(c, reservations, id, provider, manual); }
  catch (error) { if (!(error instanceof QuotaRefreshError)) throw error; }
  // Serving a retained reading skips the caller's probe, so the recovery owner probes instead.
  const retained = retainedModelQuota(t3, c, reservations, id, provider, manual)?.quota;
  if (retained) t3.onQuota?.(provider.instanceId, false);
  return retained;
}

export async function readModelQuota(t3: ModelRuntime, c: ModelConfig, reservations: Consumed, id: string, manual = false, refresh = false, reservationPercent = 0) {
  const result = (await readModelQuotas(t3, c, reservations, [id], manual, refresh, reservationPercent))[0];
  if ('error' in result) throw result.error;
  return result.quota!;
}

// Evaluate every preset on an instance from one authoritative allowance snapshot.
export async function readModelQuotas(t3: ModelRuntime, c: ModelConfig, reservations: Consumed, ids: string[], manual = false, refresh = false, reservationPercent = 0) {
  const preset = configuredModel(c, ids[0]);
  if (ids.some(id => configuredModel(c, id).model.instanceId !== preset.model.instanceId)) throw new Error('Quota models must share a provider instance');
  type Result = ({ id: string; quota: Omit<ReturnType<typeof modelQuota>, 'capturedAt'> & { capturedAt?: string; retained?: true }; error?: never } | { id: string; error: unknown; quota?: never }) & { snapshot?: Provider };
  if (!t3.provider) {
    const provider = (await t3.providers()).find(row => row.instanceId === preset.model.instanceId);
    return ids.map((id): Result => {
      try {
        if (!provider) throw new Error(`Runtime does not advertise provider ${preset.model.instanceId}`);
        const model = configuredModel(c, id), name = validateProvider(model, provider);
        return { id, snapshot: provider, quota: { provider: name, driver: provider.driver, allowed: true, hasAllowance: true, windows: [], weeklyReserveApplied: false,
          factoryRouting: { model: model.model, modelId: id, reason: `Assigned model: ${model.name}`, fableRemainingPercent: null } } };
      } catch (error) { return { id, error }; }
    });
  }
  // Replace a stale or failed reading with the retained one where it still passes.
  const fallback = (results: Result[], provider: Provider) => results.map(result => result.error instanceof QuotaRefreshError ? { id: result.id, ...retainedModelQuota(t3, c, reservations, result.id, provider, manual, reservationPercent) ?? result } as Result : result);
  const live = t3.peekProvider?.(preset.model.instanceId);
  if (live) {
    const evaluated: Result[] = ids.map(id => {
      try { return { id, quota: modelQuota(c, reservations, id, live, manual, undefined, reservationPercent), snapshot: live }; }
      catch (error) { return { id, error, snapshot: live }; }
    });
    // A forced read must reach T3: a retained fallback cannot stand in for the probe recovery needs.
    const results = refresh ? evaluated : fallback(evaluated, live);
    if (!results.some(result => result.error instanceof QuotaRefreshError)) {
      // Serving a retained reading skips the probe, so the recovery owner probes instead.
      if (results.some(result => result.quota?.retained)) t3.onQuota?.(live.instanceId, false);
      return results;
    }
  }
  for (let attempt = 0; ; attempt++) {
    const force = refresh || attempt > 0;
    const requestedAt = Date.now(), before = t3.peekProvider?.(preset.model.instanceId);
    let results: Result[];
    try {
      let provider = await t3.provider(preset.model.instanceId, force);
      const current = t3.peekProvider?.(preset.model.instanceId);
      if (before && !current) throw new Error('Provider identity changed during quota refresh');
      if (current && JSON.stringify(current) !== JSON.stringify(before)) provider = current;
      results = ids.map(id => {
        try { return { id, quota: modelQuota(c, reservations, id, provider, manual, force ? requestedAt : undefined, reservationPercent), snapshot: provider }; }
        catch (error) { return { id, error, snapshot: provider }; }
      });
    } catch (error) {
      results = ids.map(id => ({ id, error }));
    }
    if (attempt < (refresh ? 1 : 2) && results.some(result => 'error' in result && (!force || result.error instanceof QuotaRefreshError))) continue;
    const latest = results.find(result => result.snapshot)?.snapshot;
    if (latest && force) t3.onQuota?.(latest.instanceId, !results.some(result => result.error instanceof QuotaRefreshError));
    if (latest) results = fallback(results, latest);
    return results.map(result => result.error instanceof QuotaRefreshError
      ? { ...result, error: new Error(`Quota automatic refresh failed: ${result.error.message}. No run was started.`, { cause: result.error }) }
      : result);
  }
}
