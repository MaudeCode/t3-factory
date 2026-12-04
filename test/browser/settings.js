// Real app shell and Settings area; only the server is synthetic.
import { html, render } from "../../web/lib/h.js";
import "../../web/lib/theme.js";
import * as store from "../../web/lib/store.js";
import { navigate } from "../../web/lib/router.js";
import { App } from "../../web/views/App.js";
import { checkTimesFollowClock, until } from "./search.js";

const root = document.querySelector("#root");
const pause = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const budget = { reservePercent: 10, minRemainingPercent: 5 };
const initial = {
  enabled: false, concurrency: { claude: 2, codex: 1 }, pollSeconds: 60, idleMinutes: 30, monitoringTimeoutMinutes: 30, maxWaitingPRs: null,
  quota: { maxAgeSeconds: 300, claude: { fiveHour: budget, weekly: budget, fable: budget }, codex: { weekly: budget } },
  tracker: { kind: "kanvil", url: "https://tracker.example", workspaceId: "w" },
  models: [{ id: "m1", name: "Example model", automatic: true, maxDifficulty: "high", model: { instanceId: "codex", model: "example" } }],
  triage: { enabled: true, promptFile: "/prompts/triage.md" }, discovery: { promptFile: "/prompts/discovery.md", emptyCooldownHours: 24 }, upstream: { enabled: true, promptFile: "/prompts/review.md", checkMinutes: 360 },
  repair: { enabled: false, promptFile: "/prompts/repair.md", cooldownMinutes: 60, checkMinutes: 30 },
  projects: [{ trackerProjectId: "p", key: "APP", name: "Example", enabled: true, githubRepo: "example/app", repoPath: "/repos/app", baseBranch: "main", readyStatuses: ["todo"], doneStatuses: ["done"], priorityLabels: [], labelLimits: {}, upstreams: [], repairWorkflows: ["ci.yml"], scopes: ["app"], inbox: { trackerProjectId: "pin", label: "intake", maxPromotionsPerDay: 10 } }],
};
let saved, writes;
const state = () => ({ config: saved, status: { jobs: [], journal: [], triageEnabled: true, triageStreams: [{ project: "Example", projectId: "p", inboxId: "pin", label: "intake", synchronized: true, untriaged: 0, failed: 0, running: null, promoted: 0, queued: 0, blocked: 0, needsOwner: 0, limit: 10 }], triageResults: [], triageReports: [],
  repairs: [{ project: "Example", projectId: "p", repo: "example/app", branch: "main", workflow: "ci.yml", checkedAt: new Date(Date.now() - 60_000).toISOString(), checkError: null, repairing: false, pending: false, hold: "Cooling down",
    finished: { id: 812, status: "completed", conclusion: "failure", url: "https://github.com/example/app/actions/runs/812", failedJobs: ["test (ubuntu-latest)", "lint"] },
    following: { id: 813, status: "in_progress", conclusion: "", url: "https://github.com/example/app/actions/runs/813" },
    lastRepair: { jobId: "r1", state: "complete", runId: 807, endedAt: new Date(Date.now() - 20 * 60_000).toISOString(), repaired: ["test (ubuntu-latest)"], unrepaired: ["deploy"] },
    cooldownEndsAt: new Date(Date.now() + 40 * 60_000).toISOString() }] } });
// The token API as the server answers it: a secret only on create and regenerate, field errors, 204 on revoke.
let tokens, tokenCalls, made = 0;
const secretFor = () => `t3f_${String(++made).padStart(43, "x")}`;
function tokenServer(url, init = {}) {
  const method = init.method ?? "GET", body = init.body && JSON.parse(init.body), [, id, regenerate] = url.match(/^\/api\/tokens(?:\/([\w-]+)(\/regenerate)?)?$/);
  tokenCalls.push({ method, url, body });
  const view = ({ secret, ...token }) => token, find = () => tokens.find((t) => t.id === id);
  const invalid = () => body.name.trim() === "" ? { name: "Enter a name" } : tokens.some((t) => t.name === body.name.trim() && t.id !== id) ? { name: "Another token has this name" } : null;
  if (!id && method === "GET") return Response.json(tokens.map(view));
  if ((!id && method === "POST") || method === "PUT") { const fields = invalid(); if (fields) return Response.json({ message: Object.values(fields).join("; "), fields }, { status: 400 }); }
  if (!id && method === "POST") { const token = { id: `tok-${made + 1}`, name: body.name.trim(), permissions: body.permissions, createdAt: new Date(Date.now() - 60_000).toISOString(), lastUsedAt: null, secret: secretFor() }; tokens.push(token); return Response.json({ token: view(token), secret: token.secret }, { status: 201 }); }
  if (method === "PUT") { Object.assign(find(), { name: body.name.trim(), permissions: body.permissions }); return Response.json({ token: view(find()) }); }
  if (regenerate) { find().secret = secretFor(); return Response.json({ token: view(find()), secret: find().secret }); }
  if (method === "DELETE") { tokens = tokens.filter((t) => t.id !== id); return new Response(null, { status: 204 }); }
}
window.fetch = async (url, init) => {
  if (url.startsWith("/api/tokens")) return tokenServer(url, init);
  if (url === "/api/config" && init?.method === "POST") { const input = JSON.parse(init.body); writes.push(input); saved = structuredClone(input.config); return Response.json({ ok: true }); }
  if (url === "/api/sources") return Response.json({ runtime: [], tracker: { name: "Kanvil", projects: [], columns: {}, labels: ["app", "web"] } });
  if (url === "/api/history") return Response.json([]);
  if (url === "/api/repair/enabled" && init?.method === "POST") { saved = { ...saved, repair: { ...saved.repair, enabled: JSON.parse(init.body).enabled } }; return Response.json({ ok: true }); }
  return Response.json(state());
};
async function show(path = "/settings") {
  render(null, root);
  saved = structuredClone(initial); writes = []; tokens = []; tokenCalls = [];
  store.history.value = null; store.selectedProject.value = 0;
  store.providers.value = [{ instanceId: "codex", driver: "codex", status: "ready", models: [{ slug: "example", name: "Example" }] }];
  store.applyState(state(), true);
  store.auth.value = { mode: "oidc", loginUrl: "/auth/login" };
  store.authenticated.value = true;
  navigate(path, true);
  render(html`<${App} />`, root);
  await pause(150);
}
const main = () => root.querySelector("main");
const tabs = () => [...main().querySelectorAll('[aria-label="Settings"] [role="radio"]')];
const tab = (name) => tabs().find((t) => t.textContent === name);
const here = () => location.pathname + location.search;
const field = (label) => [...main().querySelectorAll(".field")].find((f) => f.querySelector(".field-label").textContent.trim().startsWith(label));
const type = async (input, value) => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); await pause(); };
const sectionOf = (el) => el.closest("section.section").querySelector("h2").textContent.trim();

async function run() {
  // The old addresses land on their tabs; the bare address opens Projects.
  for (const [old, now, name] of [["/projects", "/settings/projects", "Projects"], ["/models", "/settings/models", "Models"], ["/capacity", "/settings/limits", "Limits"], ["/settings", "/settings", "Projects"], ["/settings/sources", "/settings/sources", "Sources"]]) {
    await show(old);
    assert(here() === now && main().querySelector("h1").textContent.includes("Settings") && tab(name).getAttribute("aria-checked") === "true", `${old} opens the ${name} tab at ${now}: ${here()}`);
  }
  assert(tabs().map((t) => t.textContent).join() === "Projects,Models,Limits,Sources,Repair,Tokens", "six tabs");
  // Navigation: work first, then upkeep, Settings last.
  const names = [...root.querySelectorAll(".side nav a span")].map((el) => el.textContent.trim());
  if (names.length) assert(names.join() === "Now,Queue,Runs,Sources,Log,Storage,Settings", `the sidebar reads work, then upkeep: ${names}`);
  assert(Boolean(root.querySelector('.side a[href="/settings"][aria-current="page"], .tabbar a[href="/controls"][aria-current="location"]')), "navigation marks Settings");
  // Sources tab: each source's settings, once, bound to the paths they always had.
  const prompts = [...main().querySelectorAll(".field")].filter((f) => f.textContent.includes("Prompt file on your Mac"));
  assert(prompts.map(sectionOf).join() === "Inbox triage,Discovery,Upstream releases", `one prompt file per source: ${prompts.map(sectionOf)}`);
  await type(prompts[0].querySelector("input"), "/prompts/triage-2.md");
  await type(prompts[1].querySelector("input"), "/prompts/discovery-2.md");
  await type(prompts[2].querySelector("input"), "/prompts/review-2.md");
  const c = () => store.config.value;
  assert(c().triage.promptFile === "/prompts/triage-2.md" && c().discovery.promptFile === "/prompts/discovery-2.md" && c().upstream.promptFile === "/prompts/review-2.md", "the prompt files edit triage, discovery and upstream");
  assert(field("After finding nothing")?.querySelector('input[type="range"]') && field("Check for releases every")?.querySelector('input[type="range"]') && main().querySelector('[role="radiogroup"][aria-label="Example promotions per day"]'), "the cooldown, the check interval and each inbox's promotion limit are here");
  [...main().querySelectorAll('[aria-label="Example promotions per day"] button')].find((b) => b.textContent === "20").click(); await pause();
  assert(c().projects[0].inbox.maxPromotionsPerDay === 20, "the promotion limit edits its inbox");
  // A setting is a row: its name beside its control, stacked in a narrow column.
  const row = prompts[0], label = row.querySelector(".field-label").getBoundingClientRect(), input = row.querySelector("input").getBoundingClientRect();
  const wide = root.querySelector(".content").clientWidth > 700;
  assert(wide ? Math.abs(label.top + label.height / 2 - (input.top + input.height / 2)) < 12 && label.right <= input.left + 1 : label.bottom <= input.top + 1, `a setting row puts its name ${wide ? "beside" : "above"} its control`);
  // Unsaved edits survive a change of tab and save together.
  assert(root.querySelector(".save-bar").textContent.includes("4 unsaved changes"), `edits are counted: ${root.querySelector(".save-bar").textContent}`);
  tab("Models").click(); await pause(150);
  assert(here() === "/settings/models" && root.querySelector(".save-bar").textContent.includes("4 unsaved changes"), "switching tabs keeps unsaved edits");
  await type(main().querySelector('.detail input[type="text"]'), "Renamed model");
  tab("Limits").click(); await pause(150);
  assert(here() === "/settings/limits" && main().textContent.includes("Runs at once") && root.querySelector(".save-bar").textContent.includes("5 unsaved changes"), "Limits is the capacity page, with the edits still pending");
  root.querySelector('.save-bar button[aria-label="Save changes"]').click(); await pause(200);
  const w = writes.at(-1)?.config;
  assert(writes.length === 1 && w.triage.promptFile === "/prompts/triage-2.md" && w.discovery.promptFile === "/prompts/discovery-2.md" && w.upstream.promptFile === "/prompts/review-2.md" && w.projects[0].inbox.maxPromotionsPerDay === 20 && w.models[0].name === "Renamed model", "one save carries the edits from every tab");
  assert(!root.querySelector(".save-bar"), "saving clears the unsaved bar");
  // Projects no longer carries discovery's settings, and Discard reverts an edit.
  tab("Projects").click(); await pause(150);
  assert(!main().textContent.includes("leave a project alone") && [...main().querySelectorAll("section.section h2")].every((h) => !h.textContent.startsWith("Discovery")), "discovery's settings left the Projects tab");
  const name = [...main().querySelectorAll('.detail input[type="text"]')][0];
  if (name) { await type(name, "Changed"); root.querySelector('.save-bar button[aria-label="Discard changes"]').click(); await pause(150); assert(c().projects[0].name === "Example" && !root.querySelector(".save-bar"), "Discard reverts the edit"); }
  // Log and Storage keep their addresses under their new names.
  navigate("/activity"); await pause(150);
  assert(main().querySelector("h1").textContent.includes("Log"), "Activity is the Log");
  navigate("/cleanup"); await pause(150);
  assert(main().querySelector("h1").textContent.includes("Storage"), "Cleanup is Storage");
  assert(document.documentElement.scrollWidth <= innerWidth, "Settings fits the viewport");
  return { passed: true, viewport: [innerWidth, innerHeight], writes: writes.length };
}
// Repair tab: its own switch, the cooldown and interval controls, each project's workflows, and each workflow's live row.
async function runRepair() {
  await show("/settings/repair");
  assert(tab("Repair").getAttribute("aria-checked") === "true", "the Repair tab has its address");
  const c = () => store.config.value;
  const toggle = main().querySelector('.page-head [role="switch"][aria-label="CI repairs"]');
  assert(toggle && !toggle.checked && main().querySelector(".page-head .automation b").textContent === "Repairs paused", "the switch shows repairs paused");
  toggle.click(); await pause(200);
  assert(saved.repair.enabled === true && saved.upstream.enabled === true && saved.enabled === false && main().querySelector(".page-head .automation b").textContent === "Repairs on", "the switch flips only repairs");
  assert(field("After a repair, wait")?.querySelector('input[type="range"]') && field("Look for runs every")?.querySelector('input[type="range"]'), "the cooldown and the check interval are ranges");
  await type(field("Prompt file on your Mac").querySelector("input"), "/prompts/repair-2.md");
  const chips = main().querySelector('[role="group"][aria-label="Example workflows"]');
  await type(chips.querySelector("input"), "release.yml");
  chips.querySelector("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await pause();
  assert(c().repair.promptFile === "/prompts/repair-2.md" && c().projects[0].repairWorkflows.join() === "ci.yml,release.yml", `the prompt and workflows edit the config: ${c().projects[0].repairWorkflows}`);
  const row = main().querySelector(".release");
  assert(row && /failing/.test(row.textContent) && /812 failure: test \(ubuntu-latest\), lint/.test(row.textContent) && /813 in progress/.test(row.textContent) && /run 807/.test(row.textContent) && /left deploy/.test(row.textContent) && /cooldown ends in/.test(row.textContent), `the workflow row shows its result, followed run, last repair and cooldown: ${row?.textContent}`);
  await checkTimesFollowClock("the Repair tab", () => row.textContent);
  assert(document.documentElement.scrollWidth <= innerWidth, "the Repair tab fits the viewport");
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
// Tokens tab: create a token and copy its secret once, a field error, edit, regenerate and revoke.
// Each step waits on what it changes on the page, never on time.
async function tokensTab() {
  let copied;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { copied = text; } } });
  await show("/settings/tokens");
  assert(tab("Tokens")?.getAttribute("aria-checked") === "true" && /No tokens/.test(main().textContent), "the Tokens tab has its address and an empty list");
  const dialog = () => [...document.querySelectorAll("dialog[open]")].at(-1);
  const button = (label) => [...(dialog()?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === label || b.getAttribute("aria-label") === label);
  const chip = (name) => [...(dialog()?.querySelectorAll('[aria-label="Permissions"] button') ?? [])].find((b) => b.textContent === name);
  const row = () => main().querySelector(".release");
  const write = () => tokenCalls.findLast((c) => c.method !== "GET");
  const secretShown = () => dialog()?.querySelector('input[aria-label="Token secret"]');
  const press = async (el, what, settled) => { assert(el && !el.disabled, `${what} can be pressed`); el.click(); await until(settled, `after ${what}`); };
  const name = async (value) => { const input = dialog().querySelector(".field input"); input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); await until(() => button("Create token")?.disabled === false || button("Save")?.disabled === false, "the name is taken"); };
  const toggle = (label) => press(chip(label), label, ((before) => () => chip(label).getAttribute("aria-pressed") !== before)(chip(label)?.getAttribute("aria-pressed")));
  const create = () => press(main().querySelector('.page-head button[aria-label="Create token"]'), "Create token", () => dialog()?.querySelector(".field input"));
  await create();
  await name("laptop");
  await toggle("Read"); await toggle("Dispatch");
  await press(button("Create token"), "the dialog's Create token", secretShown);
  const first = tokens[0].secret;
  assert(write().method === "POST" && JSON.stringify(write().body) === JSON.stringify({ name: "laptop", permissions: ["read", "dispatch"] }), `create sends the name and permissions: ${JSON.stringify(write())}`);
  assert(secretShown().value === first && secretShown().readOnly, "the new secret is shown");
  await press(button("Copy token"), "Copy token", () => copied);
  assert(copied === first, "Copy puts the secret on the clipboard");
  await press(button("Done"), "Done", () => !secretShown() && row());
  assert(!document.body.innerHTML.includes(first), "closing removes the secret from the page");
  assert(/laptop/.test(row().textContent) && /Read, Dispatch/.test(row().textContent) && /never/.test(row().textContent), `the row shows the name, permissions and last use: ${row().textContent}`);
  // A duplicate name is a field error under Name.
  await create();
  await name("laptop");
  await press(button("Create token"), "the dialog's Create token", () => dialog().querySelector(".field-error"));
  assert(dialog().querySelector(".field-error").textContent === "Another token has this name" && tokens.length === 1, "a duplicate name shows its field error");
  await press(button("Cancel"), "Cancel", () => !dialog());
  // Edit replaces the name and permissions.
  await press(main().querySelector('button[aria-label="Edit laptop"]'), "Edit laptop", () => dialog()?.querySelector(".field input"));
  assert(dialog().querySelector(".field input").value === "laptop" && chip("Read").getAttribute("aria-pressed") === "true" && chip("Stop runs").getAttribute("aria-pressed") === "false", "Edit opens with the token's name and permissions");
  await name("work laptop");
  await toggle("Dispatch"); await toggle("Stop runs");
  await press(button("Save"), "Save", () => !dialog() && /work laptop/.test(row().textContent));
  assert(write().method === "PUT" && JSON.stringify(write().body) === JSON.stringify({ name: "work laptop", permissions: ["read", "stop"] }), `edit sends the new name and permissions: ${JSON.stringify(write())}`);
  assert(/Read, Stop runs/.test(row().textContent) && !secretShown(), "the row shows the edit and no secret");
  // Regenerate asks first, then shows the new secret once.
  await press(main().querySelector('button[aria-label="Regenerate work laptop"]'), "Regenerate", () => /Regenerate work laptop\?/.test(dialog()?.textContent));
  assert(tokens[0].secret === first, "Regenerate asks before it acts");
  await press(button("Regenerate"), "the confirmation's Regenerate", secretShown);
  const second = tokens[0].secret;
  assert(second !== first && secretShown().value === second, "the regenerated secret is shown");
  await press(button("Done"), "Done", () => !dialog());
  // Revoke asks first, then the row leaves.
  await press(main().querySelector('button[aria-label="Revoke work laptop"]'), "Revoke", () => /Revoke work laptop\?/.test(dialog()?.textContent));
  assert(tokens.length === 1, "Revoke asks before it acts");
  await press(button("Revoke"), "the confirmation's Revoke", () => !row());
  assert(write().method === "DELETE" && /No tokens/.test(main().textContent), "a revoked token leaves the list");
  assert(document.documentElement.scrollWidth <= innerWidth, "the Tokens tab fits the viewport");
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
window.settingsTests = { show, run, runRepair, tokens: tokensTab };
await show();
