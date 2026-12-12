// Application state and every action that changes it. Views read signals and call actions;
// nothing else talks to the API. `applyState` is the single entry point for server state: the
// event stream, the poll fallback, and every action that reloads all feed the same path.
import { signal, computed, batch } from "./h.js";
import { api, post } from "./api.js";
import { clone, uuid, moveItem, repoFromPath, ticketKey, cleanupOperationState, operationText, nowSections, OVERRIDES, PROVIDERS } from "./format.js";

// State -----------------------------------------------------------------
export const auth = signal({ mode: "pairing", loginUrl: "" });
// The running build: its release tag, else its short commit SHA.
export const version = signal("");
export const authenticated = signal(null); // null while unknown
export const loginError = signal("");
export const unavailable = signal(false); // A failed state read or an offline browser, independent of SSE retry.
export const connection = signal("connecting"); // connecting | live | retrying | polling | offline
export const config = signal(null);
export const base = signal(null);
const sectionSignals = new Map();
const sectionKeys = signal([]);
export function statusSection(key) {
  if (!sectionSignals.has(key)) sectionSignals.set(key, signal(undefined));
  return sectionSignals.get(key);
}
function writeStatus(next, delta = false) {
  batch(() => {
    const previous = sectionKeys.peek();
    const keys = delta ? [...new Set([...previous, ...Object.keys(next)])] : Object.keys(next);
    if (previous.length !== keys.length || keys.some((key, i) => key !== previous[i])) sectionKeys.value = keys;
    if (!delta) for (const key of previous) {
      if (!Object.hasOwn(next, key)) statusSection(key).value = undefined;
    }
    for (const [key, value] of Object.entries(next)) statusSection(key).value = value;
  });
}
// Epics, Up next and session-ticket rows come only to a page that asks: a view reads one through `needSection`.
// Batch new sections into the next stream snapshot. Without a stream request just the missing fields.
const held = new Set();
let wanted = null, widen = () => {};
export function needSection(key) {
  if (!held.has(key)) {
    held.add(key);
    if (!wanted) { wanted = []; queueMicrotask(readWanted); }
    wanted.push(key);
  }
  return statusSection(key);
}
async function readWanted() {
  const keys = wanted;
  wanted = null;
  if (widen()) return;
  const before = new Map(keys.map(key => [key, statusSection(key).peek()]));
  try {
    const { status = {} } = await api(`/api/state?fields=${keys}`);
    const missing = keys.filter(key => Object.hasOwn(status, key) && before.get(key) === statusSection(key).peek());
    writeStatus(Object.fromEntries(missing.map(key => [key, status[key]])), true);
  } catch { /* the next stream or fallback read includes the requested sections */ }
}
// Without its rows the stream still sends the session-ticket count and collection error.
export const sessionTicketCount = () => {
  const s = statusSection("sessionTickets").value;
  return s?.rows?.length ?? s?.total ?? 0;
};
const snapshot = computed(() => Object.fromEntries(sectionKeys.value.map(key => [key, statusSection(key).value])));
export const status = {
  get value() { return snapshot.value; },
  set value(next) { writeStatus(next); },
};
// A decision is historical; a later provider reading owns the current allowance display.
export function quotaFor(driver) {
  const direct = statusSection("decision").value?.quota;
  return [(statusSection("streams").value || []).find(s => s.driver === driver)?.quota, direct?.driver === driver ? direct : null]
    .filter(Boolean).sort((a, b) => (Date.parse(b.capturedAt) || 0) - (Date.parse(a.capturedAt) || 0))[0];
}
export const journal = computed(() => statusSection("journal").value ?? []);
export const history = signal(null); // every job, newest first, loaded on demand
export const providers = signal([]);
// The driver behind a provider instance, from T3's catalog once loaded; an instance named after its driver needs no catalog.
export const instanceDriver = (instanceId) => providers.value.find((p) => p.instanceId === instanceId)?.driver ?? (PROVIDERS.find((p) => p.driver === instanceId)?.driver ?? "claudeAgent");
export const sources = signal(null); // T3 projects, tracker projects with columns, and labels; loaded on demand
// Runtime labels arrive with the state, independently of the on-demand project catalog.
const runtimeLabels = signal({ name: "T3 Code", shortName: "T3" });
export const runtimeName = () => runtimeLabels.value.name;
export const runtimeShortName = () => runtimeLabels.value.shortName;
// The tracker's display name from its catalog; before that loads, the configured kind, capitalized.
export const trackerName = () => sources.value?.tracker.name ?? config.value.tracker.kind.replace(/^./, (c) => c.toUpperCase());
export const live = signal({ enabled: false, schedule: {}, queue: true, upstream: false, repair: false, triage: false, concurrency: { claude: 1, codex: 1, antigravity: 1 } });
export const busy = signal(false);
export const operations = signal([]);
export const launchOperations = computed(() => operations.value.filter(op => op.kind !== "cleanup"));
export const blocked = signal(null); // a manual ticket waiting on other tickets: the user picks how to run it
export const notice = signal(null);
// Requests started from Session tickets or Triage that ended without starting. The page keeps its rows in place and
// reports these in the notification area instead of adding request rows.
export const SESSION_ORIGIN = "session-tickets", TRIAGE_ORIGIN = "triage";
const startProblem = (op) => {
  const key = op.input.ticket, d = op.result?.data;
  const title = d?.reason === "blocked-ticket-plan-required" ? `${key} waits on other tickets` : op.state === "uncertain" ? `Couldn't confirm ${key} started` : `Couldn't start ${key}`;
  return { title, cause: operationText(op), subjects: [], raw: [], op };
};
export const milestoneFeeds = {
  "thread.needs_input": "Questions and approvals",
  "thread.input_resolved": "Input resolutions",
  "thread.run_settled": "Turn outcomes",
  "pr.watch_wake": "PR watch wakes",
};
// Problems listed by the top bar's notification area, each with the page it affects.
export const issues = computed(() => {
  const failed = (origin) => {
    const list = operations.value.filter((op) => op.origin === origin && !["queued", "running"].includes(op.state));
    return list.length && { problems: list.map(startProblem) };
  };
  const feedErrors = Object.entries(statusSection("milestones").value?.feeds ?? {}).filter(([, feed]) => feed.error);
  return [
    { source: "T3 session milestones", href: "/settings/sources", error: feedErrors.length && {
      problems: feedErrors.map(([name, feed]) => ({ title: milestoneFeeds[name], cause: feed.error, subjects: [], raw: [] })),
    } },
    { source: "Session tickets", href: "/queue?origin=sessions", error: statusSection("sessionTickets").value?.error },
    { source: "Epics", href: "/queue?view=epics", error: statusSection("epicsError").value },
    { source: "Session ticket starts", href: "/queue?origin=sessions", note: "Not started", error: failed(SESSION_ORIGIN) },
    { source: "Triage starts", href: "/queue?origin=reports", note: "Not started", error: failed(TRIAGE_ORIGIN) },
  ].filter((i) => i.error);
});
export const issuesOpen = signal(false);
export const selectedModel = signal(0);
export const selectedProject = signal(0);
// Ticks every second while the tab is visible so relative times stay honest. Read it through `RelativeTime`, or in a
// component whose structure depends on the time: any component that reads it re-renders whole every second.
export const clock = signal(Date.now());
let serverOffset = 0; // server clock minus browser clock
export const serverNow = () => clock.value + serverOffset;

export const dirty = computed(
  () => !!config.value && JSON.stringify(config.value) !== JSON.stringify(base.value),
);
export const jobs = computed(() => statusSection("jobs").value || []);
export const dashboard = computed(() => nowSections({
  jobs: jobs.value, plans: statusSection("plans").value ?? [], operations: launchOperations.value,
  reports: statusSection("triageReports").value ?? [], issues: issues.value,
}));

api.onUnauthorized = () => batch(() => { unavailable.value = false; authenticated.value = false; });

export function message(text, error = false) {
  notice.value = text ? { text, error, at: Date.now() } : null;
}

// Config editing --------------------------------------------------------
export const at = (path) => path.reduce((o, k) => o?.[k], config.value);
function assign(target, path, value) {
  const [key, ...rest] = path;
  const copy = Array.isArray(target) ? [...target] : { ...target };
  copy[key] = rest.length ? assign(target[key], rest, value) : value;
  return copy;
}
export function set(path, value) {
  config.value = assign(config.value, path, value);
}
export function update(mutate) {
  const next = clone(config.value);
  mutate(next);
  config.value = next;
}

// Server state ----------------------------------------------------------
export function applyState(data, reset = false) {
  batch(() => {
    const update = data.delta && data.sessionMeta;
    const rows = update && statusSection("sessionTickets").peek()?.rows;
    writeStatus(rows ? { ...data.status, sessionTickets: { at: update.at, error: update.error, rows } } : data.status, data.delta);
    if (data.now) serverOffset = Date.parse(data.now) - Date.now();
    if (!data.delta || Object.hasOwn(data, "version")) version.value = data.version ?? "";
    if (data.runtimeName && data.runtimeShortName) runtimeLabels.value = { name: data.runtimeName, shortName: data.runtimeShortName };
    if (data.config) {
      // Follow the server's config unless there are local edits; those keep their baseline so a save still detects outside changes.
      if (!config.value || reset || !dirty.value) {
        config.value = clone(data.config);
        base.value = clone(data.config);
      }
      live.value = {
        enabled: data.config.enabled,
        schedule: data.config.schedule ?? {},
        queue: data.config.queue?.enabled !== false,
        upstream: !!data.config.upstream?.enabled,
        repair: !!data.config.repair?.enabled,
        triage: !!data.config.triage?.enabled,
        concurrency: data.config.concurrency,
      };
    }
    unavailable.value = false;
    authenticated.value = true;
    if (!["live", "retrying"].includes(connection.value)) connection.value = "polling";
  });
  if (history.value && (!data.delta || Object.hasOwn(data.status, "recent"))) loadHistory().catch(() => {});
}
// Number of settings that differ between the saved config and the edits.
export const changes = computed(() => (config.value && base.value ? diff(base.value, config.value) : 0));
function diff(a, b) {
  if (a === b) return 0;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return 1;
  if (Array.isArray(a) !== Array.isArray(b) || (Array.isArray(a) && a.length !== b.length)) return 1;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let n = 0;
  for (const k of keys) n += diff(a[k], b[k]);
  return n;
}
// A dead VPN route can leave fetch pending even though the phone still has internet.
function stateReadSignal(signal) {
  const timeout = AbortSignal.timeout(15000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
export async function load(reset = false, { quiet = false, signal } = {}) {
  try {
    const asked = [...held], data = await api(`/api/state?with=${asked}`, { signal: stateReadSignal(signal) });
    if (signal?.aborted) return;
    // A section asked for while this read was out is missing from it: merge the rest, so that section stays.
    const late = [...held].filter((key) => !asked.includes(key));
    applyState(late.length ? { ...data, delta: true, status: Object.fromEntries(Object.entries(data.status ?? {}).filter(([key]) => !late.includes(key))) } : data, reset);
    return data;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error.status !== 401 && (!quiet || connection.peek() !== "live")) {
      unavailable.value = true;
      connection.value = quiet ? "retrying" : "offline";
    }
    if (!quiet && authenticated.value) message(error.message, true);
    throw error;
  }
}
export async function catalog() {
  providers.value = (await api("/api/models")).providers ?? [];
}
export async function loadSources() {
  sources.value = await api("/api/sources");
}
// The first read loads every job; later reads ask for the jobs changed since the newest change already loaded and merge them by ID.
// Reads run one at a time, so a slower read never overwrites a newer one.
let historyCursor, historyRead = Promise.resolve();
const changedAt = (j) => Math.max(Date.parse(j.createdAt) || 0, Date.parse(j.completedAt) || 0, Date.parse(j.dismissedAt) || 0);
export function loadHistory() {
  const read = historyRead.then(readHistory, readHistory);
  historyRead = read.catch(() => {});
  return read;
}
async function readHistory() {
  if (!history.value || !historyCursor) {
    const rows = await api("/api/history");
    history.value = rows;
    const newest = Math.max(0, ...rows.map(changedAt));
    historyCursor = newest ? new Date(newest).toISOString() : undefined;
    return;
  }
  const { jobs: changed, cursor } = await api(`/api/history?after=${encodeURIComponent(historyCursor)}`);
  historyCursor = cursor;
  if (!changed.length) return;
  const byId = new Map(changed.map((j) => [j.id, j])), rows = history.value.map((j) => { const next = byId.get(j.id); byId.delete(j.id); return next ?? j; });
  history.value = byId.size ? [...byId.values(), ...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) : rows;
}
export const loadRun = (id) => api(`/api/jobs/${id}/report`);

// Every action goes through here: one busy flag, one error path.
export async function run(fn) {
  if (busy.value) return;
  busy.value = true;
  try {
    return await fn();
  } catch (error) {
    message(error.message, true);
  } finally {
    busy.value = false;
  }
}

export const actions = {
  refresh: () =>
    run(async () => {
      await load();
      if (providers.value.length) await catalog();
    }),
  logout: () =>
    run(async () => {
      await api("/api/session", { method: "DELETE" });
      authenticated.value = false;
    }),
  // Each switch saves immediately; mirror the saved value into both copies so the save bar stays clean.
  // `kind` is "enabled" for ticket automation, or a config section with its own switch ("queue", "upstream", "repair", "triage").
  toggle: (kind) =>
    run(async () => {
      const section = kind === "enabled" ? null : kind;
      await post(section ? `/api/${section}/enabled` : "/api/enabled", { enabled: !live.value[kind] });
      const latest = await load();
      for (const copy of [base, config])
        copy.value = !section
          ? assign(copy.value, ["enabled"], latest.config.enabled)
          : copy.value[section]
            ? assign(copy.value, [section, "enabled"], latest.config[section]?.enabled)
            : copy.value;
    }),
  save: () =>
    run(async () => {
      await post("/api/config", { base: base.value, config: config.value });
      await load(true);
      message("Saved. New runs use these settings.");
    }),
  revert: () =>
    run(async () => {
      await load(true);
      message("Changes discarded.");
    }),
  catalog: () =>
    run(async () => {
      await catalog();
      message("Model catalog refreshed from T3.");
    }),
  ensureCatalog: () => {
    if (!providers.value.length) catalog().catch((e) => message(e.message, true));
  },
  cancelPlan: (id) =>
    run(async () => {
      await post(`/api/plans/${id}/cancel`, {});
      await load();
      message("Cancelled. Tickets already running finish on their own.");
    }),
  dismissPlanTicket: (planIds, taskId, key) =>
    run(async () => {
      try {
        for (const id of new Set(Array.isArray(planIds) ? planIds : [planIds])) await post(`/api/plans/${encodeURIComponent(id)}/dismiss`, { taskId });
      } finally {
        await load();
      }
      message(`Dismissed ${key || "ticket"} from the plan. Kanvil is unchanged.`);
    }),
  // The order queued runs, chains and running Epics get free slots in. The list moves at once; the reload settles it.
  orderPlans: async (ids) => {
    const at = (p) => { const i = ids.indexOf(p.id); return i < 0 ? ids.length : i; };
    statusSection("plans").value = [...(statusSection("plans").value ?? [])].sort((a, b) => at(a) - at(b));
    try { await post("/api/plans/order", { ids }); } catch (error) { message(error.message, true); }
    await load();
  },
  // The limits a running chain or Epic overrides from its next start on.
  planOverrides: (id, overrideLimits) =>
    run(async () => {
      await post(`/api/plans/${id}/overrides`, { overrideLimits });
      await load();
      message("Overrides saved. They apply to the tickets started next.");
    }),
  dismissSessionTicket: (ids) =>
    run(async () => {
      try {
        for (const id of new Set(Array.isArray(ids) ? ids : [ids])) await post(`/api/session-tickets/${encodeURIComponent(id)}/dismiss`, {});
      } finally {
        await load();
      }
      message("Removed from Session tickets. Kanvil tickets are unchanged.");
    }),
  // One forced triage pass in the scheduler, past the pause and the quota reserve.
  triageNow: () =>
    run(async () => {
      await post("/api/triage/run", {});
      message("Triage started for waiting reports.");
    }),
  // The owner's decision on one open inbox report: "retry" sends it through triage again, "promote" does so with the decision that it becomes a ticket, "close" cancels it.
  // With the quota reserve override selected, the first two run past the pause and the reserve, like Triage now.
  triageReport: (ticketId, key, action) =>
    run(async () => {
      await post(`/api/triage/reports/${encodeURIComponent(ticketId)}/${action}`, action !== "close" && sessionOverrides.value.includes("reserve") ? { override: true } : {});
      await load();
      message({ retry: `${key} will be triaged again.`, promote: `${key} will become a ticket.`, close: `${key} closed.` }[action]);
    }),
  // One push through Cowtail at Now, whatever the per-event settings say.
  testNotification: () =>
    run(async () => {
      const result = await post("/api/cowtail/test", {});
      // A failed post answers HTTP 502, which `post` throws and `run` shows as an error.
      message(result.ok ? "Test notification sent" : "Phone notifications are off");
    }),
  stopJob: (id) =>
    run(async () => {
      await post(`/api/jobs/${id}/stop`, {});
      await load();
      message("Stop requested. T3 confirms on the next check.");
    }),
  dismissOperation: (id) => {
    const op = operations.value.find((op) => op.id === id);
    if (!op || ["queued", "running"].includes(op.state)) return;
    operations.value = operations.value.filter((op) => op.id !== id);
    if (blocked.value?.id === id) blocked.value = null;
    saveOperations();
  },
  moveModel: (from, to) => {
    update((c) => (c.models = moveItem(c.models, from, to)));
    selectedModel.value = to;
  },
  addModel: () =>
    run(async () => {
      if (!providers.value.length) await catalog();
      const provider = providers.value.find((p) => p.driver === "codex") || providers.value[0];
      if (!provider) throw new Error("No supported provider is configured in T3.");
      update((c) =>
        c.models.push({
          id: "model-" + uuid().slice(0, 8),
          name: "New model",
          automatic: false,
          maxDifficulty: "high",
          model: { instanceId: provider.instanceId, model: "", options: [] },
        }),
      );
      const index = config.value.models.length - 1;
      chooseModel(index, provider.instanceId, "");
      selectedModel.value = index;
    }),
  removeModel: (index) => {
    selectedModel.value = Math.max(0, index - 1);
    update((c) => c.models.splice(index, 1));
  },
  ensureSources: () => {
    if (!sources.value) loadSources().catch((e) => message(e.message, true));
  },
  // A project starts from what the runtime and the tracker already know about it; everything stays editable.
  addProject: (runtime, picked) => {
    update((c) =>
      c.projects.push({
        name: runtime?.title ?? picked?.name ?? "New project",
        enabled: false,
        key: picked?.slug ?? "",
        trackerProjectId: picked?.id ?? "",
        ...(picked?.workspaceId ? { trackerWorkspaceId: picked.workspaceId } : {}),
        runtimeProjectId: runtime?.id ?? "",
        repoPath: runtime?.workspaceRoot ?? "",
        githubRepo: picked?.githubRepo ?? repoFromPath(runtime?.workspaceRoot),
        baseBranch: "main",
        ...statusesFor(picked?.id),
        priorityLabels: [],
        upstreams: [],
      }),
    );
    selectedProject.value = config.value.projects.length - 1;
  },
  removeProject: (index) => {
    selectedProject.value = Math.max(0, index - 1);
    update((c) => c.projects.splice(index, 1));
  },
  linkRuntime: (index, id) => {
    const runtime = sources.value?.runtime.find((p) => p.id === id);
    update((c) => Object.assign(c.projects[index], { runtimeProjectId: id, repoPath: runtime?.workspaceRoot ?? c.projects[index].repoPath }));
  },
  linkTracker: (index, id) => {
    const picked = sources.value?.tracker.projects.find((p) => p.id === id);
    update((c) => Object.assign(c.projects[index], { trackerProjectId: id, trackerWorkspaceId: picked?.workspaceId ?? c.projects[index].trackerWorkspaceId ?? c.tracker.workspaceId, key: picked?.slug ?? c.projects[index].key, ...statusesFor(id) }));
  },
  addUpstream: (project, entry) => update((c) => (c.projects[project].upstreams ??= []).push(entry)),
  setUpstream: (project, index, entry) => update((c) => (c.projects[project].upstreams[index] = entry)),
  removeUpstream: (project, index) => update((c) => c.projects[project].upstreams.splice(index, 1)),
};

// Ready is the first column, done is every final column, when the tracker catalog knows the project.
export function statusesFor(trackerProjectId) {
  const columns = sources.value?.tracker.columns[trackerProjectId];
  if (!columns?.length) return { readyStatuses: ["todo"], doneStatuses: ["done"] };
  const done = columns.filter((c) => c.isFinal).map((c) => c.slug);
  return { readyStatuses: [columns.find((c) => c.slug === "todo")?.slug ?? columns.find((c) => !c.isFinal)?.slug ?? columns[0].slug], doneStatuses: done.length ? done : [columns.at(-1).slug] };
}

export function chooseModel(index, instance, slug) {
  const available = providers.value.find((p) => p.instanceId === instance)?.models || [];
  const selected =
    available.find((x) => x.slug === slug) || available.find((x) => x.isDefault) || available[0];
  if (!selected) throw new Error("No models available for that provider");
  update((c) => {
    const m = c.models[index];
    m.model = {
      instanceId: instance,
      model: selected.slug,
      options: (selected.capabilities?.optionDescriptors || [])
        .filter((d) => d.type === "select")
        .map((d) => ({
          id: d.id,
          value: d.options.find((o) => o.isDefault)?.id ?? d.currentValue ?? d.options[0]?.id,
        }))
        .filter((o) => o.value !== undefined),
    };
    if (selected.slug.includes("fable")) m.quotaWindowId = "seven_day_fable";
    else delete m.quotaWindowId;
  });
}
export function setModelOption(index, id, value) {
  update((c) => {
    const m = c.models[index];
    m.model.options = [...m.model.options.filter((o) => o.id !== id), { id, value }];
  });
}

// Dispatch --------------------------------------------------------------
const storage = globalThis.localStorage;
const defaultSessionOverrides = OVERRIDES.map(([key]) => key).filter(key => key !== "providers");
let savedSessionOverrides;
try { savedSessionOverrides = JSON.parse(storage?.getItem("factorySessionOverrides") ?? "null"); } catch {}
export const sessionOverrides = signal(Array.isArray(savedSessionOverrides) ? defaultSessionOverrides.concat("providers").filter(key => savedSessionOverrides.includes(key)) : defaultSessionOverrides);
export function setSessionOverrides(value) {
  sessionOverrides.value = [...value];
  storage?.setItem("factorySessionOverrides", JSON.stringify(value));
}
let savedSessionProvider;
try { savedSessionProvider = storage?.getItem("factorySessionProvider"); } catch {}
export const sessionProvider = signal(PROVIDERS.some(p => p.driver === savedSessionProvider) ? savedSessionProvider : "auto");
export function setSessionProvider(value) {
  sessionProvider.value = value;
  storage?.setItem("factorySessionProvider", value);
}
const saveOperations = () => storage?.setItem("factoryOperations", JSON.stringify(operations.value));
const request = (id) => operations.value.find((op) => op.id === id);
const needsOperation = (op) => !op.choiceHandled && !(op.state === "done" && ["dispatched", "plan-started"].includes(op.result?.data?.reason));
function updateOperation(id, patch) {
  operations.value = operations.value.map((op) => {
    if (op.id !== id) return op;
    const state = op.kind === "cleanup" && patch.result ? cleanupOperationState(patch.result) : patch.state ?? op.state;
    return { ...op, ...patch, state, ...(!["queued", "running"].includes(state) && !op.completedAt ? { completedAt: new Date(Date.now() + serverOffset).toISOString() } : {}), id, input: op.input };
  }).filter(needsOperation);
  saveOperations();
}
export function restoreOperation() {
  try {
    const saved = storage?.getItem("factoryOperations");
    const legacy = saved ? null : JSON.parse(storage?.getItem("factoryOperation") ?? "null");
    const restored = saved ? JSON.parse(saved) : legacy ? [legacy] : [];
    if (Array.isArray(restored)) operations.value = restored.filter(needsOperation);
    saveOperations();
    storage?.removeItem("factoryOperation");
  } catch {}
  return drainOperations();
}
// One drain owns both sending and reconciliation. A running request is never re-sent on recovery.
let draining = false;
async function drainOperations() {
  if (draining) return;
  draining = true;
  try {
    while (authenticated.value) {
      const op = operations.value.find((op) => ["queued", "running"].includes(op.state));
      if (!op) break;
      if (op.state === "queued") {
        // Persist the send intent first: an interrupted write must be reconciled, never replayed.
        updateOperation(op.id, { state: "running", notReceived: false });
        try {
          const path = op.kind === "cleanup" ? "/api/cleanup/actions" : op.input.reconcile ? `/api/tickets/${encodeURIComponent(op.input.ticket)}/reconcile` : "/api/dispatch";
          updateOperation(op.id, await post(path, op.input, { "Idempotency-Key": op.id }));
        } catch (error) {
          message(error.message, true);
        }
      }
      if (request(op.id)?.state === "running") await pollOperation(op.id);
      if (request(op.id)?.state === "running") {
        if (!authenticated.value) break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      showBlockedChoice(op.id);
      void load().catch(() => {});
    }
  } finally { draining = false; }
}
export async function pollOperation(id) {
  if (request(id)?.state !== "running") return;
  try {
    updateOperation(id, await api("/api/operations/" + id));
  } catch (error) {
    if (error.status === 404) {
      updateOperation(id, {
        state: "uncertain", notReceived: true,
        result: { data: { message: "The server has no record of this request. You can retry it with the same request ID." } },
      });
    }
    message("Checking dispatch status: " + error.message, true);
  }
}
const pendingRequest = (matches) => operations.value.some((op) => matches(op.input) && ["queued", "running", "uncertain"].includes(op.state));
export function pendingRun(ticket) {
  const key = ticketKey(ticket);
  return !!key && pendingRequest((input) => ticketKey(input.ticket) === key);
}
export function pendingReview(repo) {
  return !!repo && pendingRequest((input) => input.upstream?.toLowerCase() === repo.toLowerCase());
}
export const pendingEpic = (epic) => !!epic && pendingRequest((input) => input.epic === epic);
// `origin` names the page that started the request; it stays on the saved request, never in the dispatch input.
export function startRun(input, origin) {
  if (pendingRun(input.ticket) || pendingReview(input.upstream) || pendingEpic(input.epic)) return null;
  return enqueueOperation(input, "dispatch", undefined, origin);
}
function enqueueOperation(input, kind = "dispatch", cleanupTargets, origin) {
  const id = uuid();
  if (kind === "dispatch" && input.ticket && !("ticketKeyRevision" in input) && statusSection("ticketKeyRevision").value) input = { ...input, ticketKeyRevision: statusSection("ticketKeyRevision").value };
  operations.value = [...operations.value, { id, input: clone(input), kind, state: "queued", ...(cleanupTargets ? { cleanupTargets: clone(cleanupTargets) } : {}), ...(origin ? { origin } : {}) }];
  saveOperations();
  void drainOperations();
  return id;
}
export function retryRequest(id) {
  const op = request(id);
  if (!op?.notReceived || op.state !== "uncertain") return;
  operations.value = [...operations.value.filter((op) => op.id !== id), { ...op, state: "queued", notReceived: false }];
  saveOperations();
  void drainOperations();
}
export function showBlockedChoice(id) {
  const op = request(id), d = op?.result?.data;
  if (blocked.value || op?.choiceHandled || d?.reason !== "blocked-ticket-plan-required" || !op.input?.ticket || op.input.chain) return;
  blocked.value = { id: op.id, input: clone(op.input), ticket: d.ticket, tree: d.tree, message: d.message };
}
function answerRequest(choice, reason, extra) {
  const op = request(choice?.id);
  if (!op || op.choiceHandled || op.result?.data?.reason !== reason) return;
  updateOperation(op.id, { choiceHandled: true });
  return startRun({ ...op.input, ticketKeyRevision: op.input.ticketKeyRevision, ...extra }, op.origin);
}
export function runChain(mode) {
  const choice = blocked.value;
  blocked.value = null;
  if (!["first", "all"].includes(mode)) return;
  return answerRequest(choice, "blocked-ticket-plan-required", { chain: mode });
}
// Session ---------------------------------------------------------------
export async function connect(code) {
  const match = code.match(/[#&]pair=([^&]+)/);
  await post("/api/session", { code: match ? decodeURIComponent(match[1]) : code.trim() });
  globalThis.history.replaceState(null, "", location.pathname + location.search);
  await load(true);
  restoreOperation();
}
let starting;
export function initialize(signal) {
  return starting ??= initializeOnce(signal).finally(() => { starting = undefined; });
}
async function initializeOnce(signal) {
  try {
    auth.value = await api("/api/auth", { signal: stateReadSignal(signal) });
    const sso = auth.value.mode === "oidc";
    if (new URLSearchParams(location.search).has("auth_error")) {
      loginError.value = "Sign-in was not completed or your account does not have access.";
      globalThis.history.replaceState(null, "", "/");
    }
    const pair = new URLSearchParams(location.hash.slice(1)).get("pair");
    if (pair) globalThis.history.replaceState(null, "", location.pathname + location.search);
    if (pair && !sso) await connect(pair);
    else {
      await load(true, { signal });
      if (!signal?.aborted) restoreOperation();
    }
  } catch (error) {
    if (signal?.aborted) return;
    if (error.status && error.status < 500) {
      unavailable.value = false;
      authenticated.value = false;
      if (error.status !== 401) loginError.value = error.message;
    } else {
      unavailable.value = true;
      authenticated.value = null;
    }
  }
}

// Own stream retries so a proxy response that permanently closes EventSource also recovers.
// Background reads share one abortable request and never create action notifications.
let reconnect;
export const retryConnection = () => reconnect?.();
export function subscribe() {
  let source = null, pending = null, stopped = false, widening = false;
  let offline = globalThis.navigator?.onLine === false;
  let lastEvent = 0, nextStream = 0, nextRead = Date.now() + 15000;
  let streamDelay = 1000, readDelay = 1000;
  const close = () => {
    source?.close();
    source = null;
  };
  const refresh = async () => {
    if (pending) return;
    const controller = new AbortController();
    pending = controller;
    try {
      if (authenticated.peek() === null) {
        await initialize(controller.signal);
        if (unavailable.peek()) throw new Error("Factory is unreachable");
      } else await load(false, { quiet: true, signal: controller.signal });
      readDelay = 1000;
      nextRead = Date.now() + 15000;
      if (typeof EventSource === "undefined" && !controller.signal.aborted) connection.value = "polling";
    } catch {
      nextRead = Date.now() + readDelay;
      readDelay = Math.min(readDelay * 2, 30000);
      if (!authenticated.value) close();
    } finally {
      if (pending === controller) pending = null;
    }
  };
  const open = () => {
    if (source || typeof EventSource === "undefined" || Date.now() < nextStream) return;
    const current = source = new EventSource(`/api/events?with=${[...held]}${held.has("sessionTickets") ? "&sessionMeta=1" : ""}`);
    current.addEventListener("heartbeat", () => {
      if (source === current) lastEvent = Date.now();
    });
    current.addEventListener("state", (e) => {
      if (stopped || source !== current || !authenticated.value) return;
      lastEvent = Date.now();
      const data = JSON.parse(e.data);
      pending?.abort();
      widening = false;
      connection.value = "live";
      applyState(data);
      streamDelay = readDelay = 1000;
      nextRead = Date.now() + 15000;
    });
    current.onerror = () => {
      if (stopped || source !== current) return;
      const wasLive = connection.value === "live";
      close();
      connection.value = "retrying";
      nextStream = Date.now() + streamDelay;
      streamDelay = Math.min(streamDelay * 2, 30000);
      // Check for an expired session promptly, without overlapping reads or bypassing backoff.
      if (wasLive || readDelay === 1000) nextRead = Math.min(nextRead, Date.now());
    };
  };
  const tick = () => {
    if (stopped) return;
    // A hidden tab keeps its clock still, so nothing re-renders in the background; `resume` sets it on return.
    if (!document.hidden) clock.value = Date.now();
    if (!authenticated.value) {
      close();
      if (authenticated.peek() === false) pending?.abort();
      if (authenticated.peek() === null && unavailable.peek() && !document.hidden && !offline && Date.now() >= nextRead) void refresh();
      return;
    }
    if (offline) { unavailable.value = true; connection.value = "retrying"; return; }
    if (document.hidden) return;
    // Wi-Fi can stay online when the private route disappears. Probe after two missed server heartbeats.
    if (connection.peek() === "live" && Date.now() - lastEvent >= 60000) {
      close();
      connection.value = "retrying";
      nextStream = nextRead = 0;
    }
    open();
    if ((widening || connection.value !== "live") && Date.now() >= nextRead) void refresh();
  };
  const disconnect = () => {
    if (stopped) return;
    offline = true;
    unavailable.value = true;
    if (authenticated.peek() === false) authenticated.value = null;
    close();
    pending?.abort();
    if (authenticated.value) connection.value = "retrying";
  };
  const resume = (event) => {
    if (event.type === "online") offline = false;
    if (document.hidden || stopped) return;
    clock.value = Date.now();
    if (offline) return;
    nextStream = nextRead = 0;
    if (authenticated.value) connection.value = "retrying";
    close();
    tick();
  };
  reconnect = () => { if (globalThis.navigator?.onLine !== false) resume({ type: "online" }); };
  widen = () => {
    if (stopped || offline || !authenticated.peek() || typeof EventSource === "undefined") return false;
    close();
    open();
    if (!source) return false;
    // A heartbeat alone cannot satisfy the new subscription. Keep the fallback armed until a state frame.
    widening = true;
    pending?.abort();
    nextRead = Date.now() + 1000;
    return true;
  };
  if (offline) disconnect();
  const timer = setInterval(tick, 1000);
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("online", resume);
  window.addEventListener("offline", disconnect);
  return () => {
    stopped = true;
    reconnect = undefined;
    widen = () => {};
    clearInterval(timer);
    close();
    pending?.abort();
    document.removeEventListener("visibilitychange", resume);
    window.removeEventListener("online", resume);
    window.removeEventListener("offline", disconnect);
  };
}

// Cleanup uses the same persisted, non-replaying request queue as dispatch.
async function cleanupRead(path, input, signal, get = false) {
  const inspectionId = uuid();
  const cancel = () => { if (!get) void post("/api/cleanup/cancel", { inspectionId }).catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await api(get ? path + "?" + new URLSearchParams(Object.entries(input).filter(([, v]) => v !== "" && v != null)) : path,
      { signal, ...get ? {} : { method: "POST", body: JSON.stringify({ ...input, inspectionId }) } });
  } finally { signal?.removeEventListener("abort", cancel); }
}
export const loadCleanup = (filters = {}, signal) => cleanupRead("/api/cleanup", { ...filters, actions: 0 }, signal, true);
export async function inspectCleanup(target, review = false, signal) {
  const detail = await cleanupRead("/api/cleanup/" + (review ? "review" : "inspect"), target, signal);
  for (const action of detail.actions ?? []) {
    const op = request(action.id);
    if (op?.kind === "cleanup" && ["confirmed", "failed", "uncertain"].includes(action.state)) updateOperation(op.id, { state: "done", result: { ...op.result, data: action } });
  }
  return detail;
}
export function cleanupOperationHolds(op, target) {
  if (["queued", "running", "uncertain"].includes(op.state)) return true;
  return op.result?.data?.state === "uncertain" && !op.result.data.outcomes?.some(o => o.path === target.path && ["confirmed", "failed"].includes(o.state));
}
export function startCleanup(input, target) {
  const pending = operations.value.filter(op => op.kind === "cleanup" && (["queued", "running", "uncertain"].includes(op.state) || op.result?.data?.state === "uncertain"));
  // Old saved force requests have no target metadata; preserve their conservative hold until reconciled.
  if (pending.some(op => op.input.type === "force" && !op.cleanupTargets)) return null;
  const key = t => `${t.projectId}:${t.path}`;
  const held = new Set(pending.flatMap(op => (op.cleanupTargets ?? op.input.targets ?? []).filter(t => cleanupOperationHolds(op, t))).map(key));
  if (input.type === "force") {
    if (pending.some(op => op.input.reviewId === input.reviewId) || target && held.has(key(target))) return null;
    return enqueueOperation(input, "cleanup", target ? [target] : undefined);
  }
  const seen = new Set();
  const targets = input.targets.filter(t => { const k = key(t); if (held.has(k) || seen.has(k)) return false; seen.add(k); return true; });
  // One request per worktree, sent in order, so each row settles on its own as soon as it is done.
  let first = null;
  for (const target of targets) { const id = enqueueOperation({ ...input, targets: [target] }, "cleanup", [target]); first ??= id; }
  return first;
}
export function stopCleanupQueue() {
  operations.value = operations.value.map(op => op.kind === "cleanup" && op.state === "queued" ? { ...op, state: "cancelled", result: { data: { message: "Stopped before sending", outcomes: (op.cleanupTargets ?? op.input.targets ?? []).map(t => ({ path: t.path, state: "cancelled", message: "Stopped before sending" })) } } } : op);
  saveOperations();
}
