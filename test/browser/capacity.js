// Actual Capacity controls and config save flow; only the server is synthetic.
import { html, render } from '../../web/lib/h.js';
import '../../web/lib/theme.js';
import * as store from '../../web/lib/store.js';
import { navigate } from '../../web/lib/router.js';
import { App } from '../../web/views/App.js';
import { until, settle, checkTimesFollowClock } from './search.js';
const budget = { reservePercent: 10, minRemainingPercent: 5 };
const initial = {
  enabled: false, concurrency: { claude: 2, codex: 6, antigravity: 1 }, models: [], projects: [], pollSeconds: 60, idleMinutes: 30, monitoringTimeoutMinutes: 30, maxWaitingPRs: null,
  quota: { maxAgeSeconds: 300, claude: { fiveHour: budget, weekly: budget, fable: budget }, codex: { weekly: budget }, antigravity: { fiveHour: budget, weekly: budget } },
};
let saved = structuredClone(initial), writes = [], fixtureJobs = [], quotaStatus = {};
const state = () => ({ config: saved, status: { jobs: fixtureJobs, journal: [], ...quotaStatus } });
let testReplies = [];
window.fetch = async (url, init) => {
  if (url === '/api/cowtail/test' && init?.method === 'POST') { const [status, body] = testReplies.shift(); return Response.json(body, { status }); }
  if (url === '/api/config' && init?.method === 'POST') { const input = JSON.parse(init.body); writes.push(input); saved = structuredClone(input.config); return Response.json({ ok: true }); }
  if (url === '/api/sources') return Response.json({ runtime: [], tracker: { name: "Kanvil", projects: [], columns: {}, labels: ['app', 'web', 'test'] } });
  return Response.json(state());
};
const root = document.querySelector('#root');
const assert = (ok, message) => { if (!ok) throw new Error(message); };
async function mount(route = '/capacity') {
  render(null, root); store.history.value = null; store.applyState(state(), true); navigate(route, true); render(html`<${App} />`, root); await settle();
}
async function show() { saved = structuredClone(initial); writes = []; fixtureJobs = []; quotaStatus = {}; await mount(); }
const allowance = (fiveHour, capturedAt) => ({ driver: 'claudeAgent', capturedAt, windows: [...fiveHour ? [{ name: 'fiveHour', remaining: 88 }] : [], { name: 'weekly', remaining: 55 }], factoryRouting: { fableRemainingPercent: 74 } });
async function showAllowance(fiveHour = false, historicalFiveHour = true) {
  await show();
  quotaStatus = { decision: { quota: allowance(historicalFiveHour, '2026-10-31T10:00:00Z') }, streams: [{ driver: 'claudeAgent', quota: allowance(fiveHour, '2026-10-31T12:00:00Z') }] };
  await mount();
}
async function allowances() {
  const claudeSection = () => [...root.querySelectorAll('section.section')].find(s => s.querySelector('h2')?.textContent.includes('Claude allowance'));
  const claudeMachine = () => [...root.querySelectorAll('.machine')].find(m => m.querySelector('h3')?.textContent.includes('Claude'));
  await show();
  assert(claudeSection().textContent.includes('Five-hour'), 'unknown quota retains the existing no-reading controls');
  await showAllowance(false, false);
  assert(!claudeSection().textContent.includes('Five-hour'), 'weekly-only Capacity omits the five-hour meter and controls');
  const configBefore = JSON.stringify(store.config.value);
  await showAllowance(false, true);
  assert(!claudeSection().textContent.includes('Five-hour'), 'an older decision cannot restore an absent five-hour window');
  assert(claudeSection().textContent.includes('Weekly') && claudeSection().textContent.includes('Fable'), 'weekly and dedicated allowance controls remain');
  await mount('/');
  assert(!claudeMachine().textContent.includes('Five-hour'), 'the dashboard also uses the newer weekly-only snapshot');
  quotaStatus.streams[0].quota = allowance(true, '2026-10-31T13:00:00Z');
  store.applyState(state()); await settle();
  assert(claudeMachine().textContent.includes('Five-hour'), 'a newly reported window appears on the dashboard');
  await mount();
  assert(claudeSection().textContent.includes('Five-hour'), 'a reported five-hour window retains its controls');
  quotaStatus.decision.quota = allowance(false, '2026-10-31T14:00:00Z');
  store.applyState(state()); await settle();
  assert(!claudeSection().textContent.includes('Five-hour'), 'a newer decision can remove an older stream window');
  assert(JSON.stringify(store.config.value) === configBefore && !store.dirty.value, 'live window switching never changes stored reserve settings');
  assert(document.documentElement.scrollWidth <= innerWidth, 'allowance controls fit the viewport');
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
const group = provider => root.querySelector(`[role="radiogroup"][aria-label="${provider} runs at once"]`);
const field = provider => root.querySelector(`[aria-label="${provider} runs at once, custom limit"]`);
const more = provider => group(provider).lastElementChild;
const key = (el, k) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
// Opens the last slot's box, types, and presses Enter.
async function enter(provider, text) {
  more(provider).click(); await settle();
  const el = field(provider); el.value = text; el.dispatchEvent(new Event('input', { bubbles: true })); key(el, 'Enter'); await settle();
  return el;
}
async function liveEdit() {
  await show();
  for (const provider of ['Claude', 'Codex', 'Antigravity']) {
    more(provider).click(); await settle();
    const el = field(provider);
    for (const text of ['', '1', '12']) {
      el.value = text; el.dispatchEvent(new Event('input', { bubbles: true })); await settle();
      store.clock.value += 1000; await settle();
      store.applyState(state()); await settle();
      assert(field(provider) === el && document.activeElement === el, `${provider} keeps the same focused custom input during live refresh`);
      assert(el.value === text, `${provider} custom draft survives live refresh: expected ${JSON.stringify(text)}, got ${JSON.stringify(el.value)}`);
      assert(!store.dirty.value, 'typing alone does not commit the custom limit');
    }
    key(el, 'Enter'); await settle();
    assert(more(provider).textContent === '12', `${provider} commits the retained draft`);
    await store.actions.save(); await mount();
    assert(more(provider).textContent === '12', `${provider} retained draft survives Save and reload`);
    more(provider).click(); await settle();
    const reopened = field(provider);
    assert(reopened.value === '12', 'reopening starts with the saved limit');
    reopened.value = '30'; reopened.dispatchEvent(new Event('input', { bubbles: true })); await settle();
    key(reopened, 'Escape'); await settle();
    assert(more(provider).textContent === '12', 'Escape discards the retained draft');
    more(provider).click(); await settle();
    const blurred = field(provider);
    assert(blurred.value === '12', 'reopening discards the cancelled draft');
    blurred.value = '14'; blurred.dispatchEvent(new Event('input', { bubbles: true })); await settle();
    store.clock.value += 1000; await settle(); blurred.blur(); await settle();
    assert(more(provider).textContent === '14', 'leaving a valid draft commits it after a refresh');
    await store.actions.save(); await mount();
  }
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
async function run() {
  await liveEdit();
  await show();
  assert(!field('Claude') && more('Claude').textContent === '7+', 'the custom box stays closed until the last slot is chosen');
  await enter('Claude', '12'); await enter('Codex', '7');
  assert(store.config.value.concurrency.claude === 12 && store.config.value.concurrency.codex === 7, 'both providers accept values above six');
  assert(!field('Claude') && more('Claude').textContent === '12' && more('Claude').getAttribute('aria-checked') === 'true', 'a custom limit shows as the checked last slot');
  assert(store.dirty.value && root.querySelector('[aria-label="Unsaved changes"]'), 'the existing save flow tracks custom edits');
  root.querySelector('[aria-label="Unsaved changes"] button:last-child').click();
  await until(() => !store.busy.value && !store.dirty.value); await settle();
  assert(writes.length === 1 && saved.concurrency.claude === 12 && saved.concurrency.codex === 7 && !store.dirty.value, 'Save persists integer capacities');
  await mount(); assert(more('Claude').textContent === '12' && more('Codex').textContent === '7', 'saved custom limits survive reload');
  for (const text of ['', '-1', '1.5', '1e999', '9007199254740992']) {
    const el = await enter('Claude', text);
    assert(store.config.value.concurrency.claude === 12, `invalid input ${text} never enters the config`);
    assert(field('Claude'), 'Enter on invalid input keeps the box open');
    el.dispatchEvent(new FocusEvent('blur')); await settle();
    assert(!field('Claude') && more('Claude').textContent === '12', 'leaving invalid input restores the accepted limit');
  }
  more('Claude').click(); await settle();
  const box = field('Claude'); assert(box.value === '12' && document.activeElement === box, 'the box opens focused on the current limit');
  box.value = '40'; key(box, 'Escape'); await settle();
  assert(!field('Claude') && store.config.value.concurrency.claude === 12, 'Escape discards the edit');
  await enter('Claude', '1000000');
  assert(store.config.value.concurrency.claude === 1000000, 'large integers are accepted');
  assert(document.activeElement === more('Claude'), 'Enter returns focus to the custom slot');
  const radios = [...group('Claude').querySelectorAll('[role="radio"]')];
  for (const [move, value] of [['ArrowRight', 0], ['ArrowDown', 1], ['ArrowRight', 2], ['ArrowUp', 1], ['ArrowLeft', 0], ['ArrowRight', 1], ['Home', 0]]) {
    key(document.activeElement, move); await settle();
    assert(store.config.value.concurrency.claude === value && document.activeElement === radios[value] &&
      radios.every((button, i) => button.tabIndex === (i === value ? 0 : -1)), `${move} moves the only tab stop to the chosen limit ${value}`);
  }
  key(document.activeElement, 'End'); await settle();
  assert(field('Claude') && document.activeElement === field('Claude'), 'End opens the custom slot');
  key(field('Claude'), 'ArrowLeft'); key(field('Claude'), 'Escape'); await settle();
  assert(document.activeElement === more('Claude') && store.config.value.concurrency.claude === 0, 'editing keeps the arrows and Escape returns to the custom slot');
  store.status.value = { ...store.status.value, jobs: Array.from({ length: 8 }, (_, i) => ({ id: String(i), state: 'running', providerDriver: 'codex' })) }; await settle();
  assert(root.textContent.includes('8 running'), 'the actual running count remains visible');
  assert(root.querySelectorAll('.slots button').length === 24, 'custom limits and running counts never generate a button for each run');
  await enter('Codex', '0');
  assert(store.config.value.concurrency.codex === 0 && group('Codex').querySelector('[aria-checked="true"]').textContent === 'Off', 'zero means Off');
  group('Claude').querySelector('[aria-label="3 at once"]').click(); await settle();
  assert(store.config.value.concurrency.claude === 3 && more('Claude').textContent === '7+', 'quick picks clear the custom slot');
  assert(document.documentElement.scrollWidth <= innerWidth, 'capacity controls stay within the viewport');
  return { passed: true, viewport: [innerWidth, innerHeight], writes: writes.length };
}
async function showLabels() {
  saved = { ...structuredClone(initial), tracker: { kind: "kanvil", url: 'https://tracker.example.test', workspaceId: 'workspace' }, discovery: { emptyCooldownHours: 24 }, projects: [{ name: 'Example app', key: 'APP', trackerProjectId: 'app-project', runtimeProjectId: 'app-project', enabled: true, repoPath: '/example/app', githubRepo: 'example/app', baseBranch: 'main', readyStatuses: ['todo'], doneStatuses: ['done'], priorityLabels: [], labelLimits: { app: 2, web: 1 }, upstreams: [] }] };
  writes = [];
  fixtureJobs = [
    ...['one', 'two'].map(id => ({ id, projectId: 'app-project', labels: ['app'], state: 'waiting' })),
    { id: 'web', projectId: 'app-project', labels: ['web'], state: 'running' },
    { id: 'done', projectId: 'app-project', labels: ['app'], state: 'complete' },
    { id: 'other', projectId: 'other-project', labels: ['app'], state: 'waiting' },
  ];
  await openLimits();
}
// Label limits live in the project's Scheduling view.
async function openLimits() {
  await mount('/projects');
  root.querySelector('[role="radiogroup"][aria-label="Project settings"] [role="radio"]:nth-child(2)').click(); await settle();
  root.querySelector('.label-limits').scrollIntoView({ block: 'center' }); await settle();
}
const mode = label => root.querySelector(`[role="radiogroup"][aria-label="${label} block mode"]`);
const chosenMode = label => mode(label)?.querySelector('[aria-checked="true"]')?.getAttribute('aria-label');
async function choose(label, text) {
  const option = mode(label).querySelector(`[aria-label="${text}"]`);
  assert(option, `${text} is available`); option.click(); await settle();
}
async function labelModes() {
  await showLabels();
  assert(chosenMode('app') === 'Running block', 'legacy numeric limits show a Running block selector');
  assert([...mode('app').querySelectorAll('button')].map(b => `${b.querySelectorAll('svg').length} ${b.dataset.tip}`).join() === '1 Full block,1 Running block', 'each mode is a radio with a glyph and its name as the tooltip');
  assert(root.querySelector('.label-limit').textContent.includes('0 running'), 'running mode excludes waiting jobs');
  await choose('app', 'Full block');
  assert(root.querySelector('.label-limit').textContent.includes('2 open'), 'full mode counts waiting jobs, excluding completed and other-project runs');
  assert(chosenMode('web') === 'Running block', 'each label chooses its mode independently');
  const appSlots = () => root.querySelector('[aria-label="app runs at once"]');
  appSlots().querySelector('[aria-label="3 at once"]').click(); await settle();
  assert(store.config.value.projects[0].labelLimits.app.limit === 3 && store.config.value.projects[0].labelLimits.app.mode === 'full', 'editing capacity preserves full mode');
  await store.actions.save(); await openLimits();
  assert(chosenMode('app') === 'Full block' && store.config.value.projects[0].labelLimits.app.limit === 3, 'mode and count survive Save/reload');
  await choose('app', 'Running block');
  assert(root.querySelector('.label-limit').textContent.includes('0 running'), 'changing back releases waiting reservations in the display');
  appSlots().querySelector('.slot-off').click(); await settle();
  await store.actions.save(); await openLimits();
  assert(store.config.value.projects[0].labelLimits.app.limit === 0 && chosenMode('app') === 'Running block', 'Off and running mode survive Save/reload');
  root.querySelector('[aria-label="Remove the app limit"]').click(); await settle();
  assert(!mode('app') && mode('web'), 'removing a label removes its mode without affecting another label');
  const add = root.querySelector('[role="combobox"][aria-label^="Limit a label:"]'); add.click(); await settle();
  [...document.querySelectorAll('[role="option"]')].find(el => el.textContent.trim() === 'app').click(); await settle();
  assert(chosenMode('app') === 'Running block', 're-added labels start with running semantics');
  for (const el of root.querySelectorAll('.label-limit, .label-limit .slots')) assert(el.getBoundingClientRect().right <= innerWidth, 'label controls stay within the viewport');
  assert(document.documentElement.scrollWidth <= innerWidth, 'Projects has no horizontal overflow');
  return { passed: true, viewport: [innerWidth, innerHeight], writes: writes.length };
}
async function showModels() {
  const models = ['Sol', 'Astra'].map(name => ({
    id: name.toLowerCase(), name, automatic: name === 'Astra', maxDifficulty: 'high',
    model: { instanceId: 'codex', model: 'fixture-' + name.toLowerCase() },
  }));
  saved = { ...structuredClone(initial), models };
  quotaStatus = { streams: [{ driver: 'codex', quota: { factoryRouting: { modelId: 'sol' } }, models: [{ id: 'sol', name: 'Sol', reason: 'ready' }] }] };
  fixtureJobs = [{ id: 'existing', state: 'running', modelSelection: models[0].model }];
  store.providers.value = [{ instanceId: 'codex', driver: 'codex', status: 'ready', models: models.map(m => ({ slug: m.model.model, name: m.name })) }];
  await mount('/models');
}
async function manualModelStatus() {
  await showModels();
  assert(root.querySelector('.detail-head').textContent.includes('manual only'), 'a quota reading cannot mark a manual model as next');
  await mount('/');
  const reasons = root.querySelector('.model-reasons');
  assert(reasons.textContent.includes('Sol') && reasons.textContent.includes('manual only') && !reasons.textContent.includes('next'), 'Now shows manual only despite stale quota');
}
async function modelRemoval() {
  await showModels();
  const remove = () => root.querySelector('.detail-head .btn-danger');
  assert(!remove().disabled, 'an open Sol run must not prevent removing its preset');
  remove().click();
  await store.actions.save();
  await mount('/models');
  assert(store.config.value.models.length === 1 && store.config.value.models[0].id === 'astra', 'only Astra remains after reload');
  assert(remove().disabled, 'the last preset must stay configured');
  assert(store.jobs.value[0].modelSelection.model === 'fixture-sol', 'the open run keeps Sol');
}
async function settingsLayout() {
  const check = title => {
    assert(root.querySelector('h1')?.textContent.includes('Settings') && root.querySelector('[aria-label="Settings"] [aria-checked="true"]')?.textContent === title, `${title} renders its real settings tab`);
    assert(document.documentElement.scrollWidth <= innerWidth, `${title} fits the viewport`);
    for (const el of root.querySelectorAll('.detail input, .detail .select, .detail .slots, .detail .segmented')) {
      const r = el.getBoundingClientRect();
      assert(r.left >= 0 && r.right <= innerWidth + 1, `${title} editor controls stay in bounds`);
    }
    if (matchMedia('(pointer: coarse)').matches) {
      for (const el of root.querySelectorAll('.detail .btn, .detail .select > button, .detail .segmented button')) {
        // The entrance animation translates by fractional pixels; check the exact layout size, without rounding transformed bounds.
        assert(el.offsetHeight >= 44 && parseFloat(getComputedStyle(el).height) >= 44, `${title} main buttons retain 44px touch targets: ${el.getAttribute('aria-label') || el.textContent}`);
      }
    }
  };
  await showLabels(); scrollTo(0, 0); await settle();
  check('Projects');
  // The name is on the Setup sub-tab; the label fixture opens on Scheduling.
  [...root.querySelectorAll('[aria-label="Project settings"] button')].find(b => b.textContent.startsWith('Setup')).click(); await settle();
  check('Projects');
  const projectName = root.querySelector('.detail input[type="text"]');
  projectName.value = 'Updated project'; projectName.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  assert(store.config.value.projects[0].name === 'Updated project', 'Projects keeps its ordinary edit binding on touch screens');
  await store.actions.revert();
  saved = { ...saved, models: [{ id: 'example-model', name: 'Example model', automatic: true, maxDifficulty: 'high', model: { instanceId: 'codex', model: 'example' } }] };
  store.providers.value = [{ instanceId: 'codex', driver: 'codex', status: 'ready', models: [{ slug: 'example', name: 'Example' }] }];
  await mount('/models');
  check('Models');
  const modelName = root.querySelector('.detail input[type="text"]');
  modelName.value = 'Updated model'; modelName.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  assert(store.config.value.models[0].name === 'Updated model', 'Models keeps its ordinary edit binding on touch screens');
  root.querySelector('[role="radiogroup"][aria-label="Hardest ticket"] button').click(); await settle();
  assert(store.config.value.models[0].maxDifficulty === 'low', 'Models difficulty choices still change the selected model');
  await store.actions.revert();
  return { passed: true, views: ['Projects', 'Models'], viewport: [innerWidth, innerHeight] };
}
// The scheduling setting through its real Toggle, Save and reload.
async function epicHold() {
  await show();
  const toggle = () => root.querySelector('[aria-label="Hold Epic tickets until the Epic starts"]') ?? [...root.querySelectorAll('label.toggle')].find(el => el.textContent.includes('Hold Epic tickets')).querySelector('input, button');
  const on = () => toggle().checked ?? toggle().getAttribute('aria-checked') === 'true';
  assert(toggle() && !on(), 'the hold starts off without a saved value');
  toggle().click(); await settle();
  assert(store.config.value.holdEpicTicketsUntilStarted === true && store.dirty.value, 'the toggle edits the config draft');
  await store.actions.save(); await mount();
  assert(writes.at(-1).config.holdEpicTicketsUntilStarted === true && on(), 'the setting survives Save and reload');
  const row = root.querySelector('label.toggle').getBoundingClientRect();
  assert(row.left >= 0 && row.right <= innerWidth, 'the row fits the viewport');
  assert(document.documentElement.scrollWidth <= innerWidth, 'Capacity has no horizontal overflow');
  await show();
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
// Both providers report a weekly reset, so the schedule offers each.
// Both resets are days ahead of whenever the fixture loads: a date written here would pass, and a reset that has
// passed reads "now" however far the clock check moves it.
const hoursAhead = hours => new Date(Date.now() + hours * 3_600_000).toISOString();
const RESETS = { claudeAgent: hoursAhead(30), codex: hoursAhead(86) };
async function showSchedule(schedule = {}, enabled = false) {
  await show();
  saved = { ...structuredClone(initial), enabled, schedule: { onAt: null, offAt: null, offAtReset: null, ...schedule } };
  quotaStatus = { streams: Object.entries(RESETS).map(([driver, resetsAt]) => ({ driver, quota: { driver, capturedAt: '2026-11-22T18:00:00.000Z', windows: [{ name: 'weekly', remaining: 27, reserved: 2, resetsAt }] } })) };
  await mount();
}
const timer = name => root.querySelector(`[role="radiogroup"][aria-label="Turn ${name}"]`);
const timerBox = name => root.querySelector(`input[aria-label="Turn ${name} at"]`);
async function pick(name, text) { [...timer(name).querySelectorAll('button')].find(b => b.textContent.trim() === text).click(); await settle(); }
// The schedule's choices through the real controls, Save and reload.
async function schedule() {
  await showSchedule();
  assert([...timer('off').querySelectorAll('button')].map(b => b.textContent.trim()).join() === 'By hand,Weekly reset,At a time', 'a weekly reading offers its reset');
  await pick('off', 'Weekly reset');
  assert(JSON.stringify(store.config.value.schedule) === JSON.stringify({ onAt: null, offAt: RESETS.claudeAgent, offAtReset: 'claude' }), 'Weekly reset starts on the provider that resets first');
  [...root.querySelectorAll('[role="radiogroup"][aria-label="Weekly reset of"] button')].find(b => b.textContent.trim() === 'Codex').click(); await settle();
  assert(JSON.stringify(store.config.value.schedule) === JSON.stringify({ onAt: null, offAt: RESETS.codex, offAtReset: 'codex' }), 'a reset choice stores that provider and its reset time');
  assert(!timerBox('off'), 'a reset shows its time without a box to edit');
  await checkTimesFollowClock('Limits', () => root.querySelector('.timer small').textContent);
  await pick('off', 'Weekly reset');
  assert(store.config.value.schedule.offAtReset === 'codex', 'choosing Weekly reset again keeps the picked provider');
  await pick('off', 'At a time'); await pick('on', 'At a time');
  assert(store.config.value.schedule.offAtReset === null && timerBox('off') && timerBox('on'), 'a chosen time shows its box and drops the reset');
  const box = timerBox('off'); box.value = '2026-12-01T07:30'; box.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  assert(store.config.value.schedule.offAt === new Date(2026, 11, 1, 7, 30).toISOString(), 'the box stores the local time as an ISO time');
  box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  assert(timerBox('off') && store.config.value.schedule.offAt === new Date(2026, 11, 1, 7, 30).toISOString(), 'a date being retyped keeps the stored time');
  await pick('on', 'By hand');
  assert(store.config.value.schedule.onAt === null && !timerBox('on'), 'By hand clears the timer');
  await store.actions.save(); await mount();
  assert(writes.at(-1).config.schedule.offAt === new Date(2026, 11, 1, 7, 30).toISOString() && timerBox('off')?.value === '2026-12-01T07:30', 'the schedule survives Save and reload');
  for (const el of root.querySelectorAll('.segmented, input[type="datetime-local"]')) { const r = el.getBoundingClientRect(); assert(r.left >= 0 && r.right <= innerWidth + 1, 'schedule controls stay in bounds'); }
  assert(document.documentElement.scrollWidth <= innerWidth, 'Limits has no horizontal overflow');
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
// The Automation switch names the schedule's next change to it.
async function scheduleStatus() {
  const soon = new Date(Date.now() + 2 * 3_600_000 + 30_000).toISOString(), auto = () => document.querySelector('.auto');
  await showSchedule({ offAt: soon, onAt: soon }, true);
  assert(auto().dataset.tip.startsWith('Automation on. Turns off '), `an armed off timer is named on the switch: ${auto().dataset.tip}`);
  await showSchedule({ offAt: soon, onAt: soon }, false);
  assert(auto().dataset.tip.startsWith('Automation paused. Turns on '), `a paused switch names its on timer: ${auto().dataset.tip}`);
  await showSchedule({}, true);
  assert(auto().dataset.tip === 'Automation on', 'no timer leaves the plain state');
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
const COWTAIL = { url: 'https://cowtail.example.test', events: { needsYou: 'today', failed: 'today', providerAuth: 'now', quotaHold: 'today', noPr: 'today', finished: 'whenever', intake: 'whenever', intakeProblems: 'today', intakePromoted: 'whenever', intakeHeld: 'today', intakeNeedsYou: 'today' } };
const notificationSection = () => [...root.querySelectorAll('section.section')].find(el => el.querySelector('h2')?.textContent.startsWith('Phone notifications'));
const chosenDelivery = label => notificationSection().querySelector(`[role="radiogroup"][aria-label="${label}"] [aria-checked="true"]`).textContent.trim();
const NOTIFICATIONS = '/settings/notifications';
async function showNotifications(cowtail = COWTAIL) { await show(); saved = { ...structuredClone(initial), ...cowtail ? { cowtail: structuredClone(cowtail) } : {} }; await mount(NOTIFICATIONS); }
// With Cowtail off the section explains how to turn it on and offers no choices.
async function notificationsOff() {
  await showNotifications(null);
  assert(notificationSection()?.textContent.includes('COWTAIL_TOKEN') && !notificationSection().querySelector('[role="radiogroup"]'), 'the off section shows the setup hint and no choices');
  assert(notificationSection().querySelectorAll('button[aria-label="Send a test notification"]').length === 1, 'the test button is still offered');
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
// Off/Whenever/Today/Now groups through the real Segmented control, Save and reload.
async function notificationChoices() {
  await showNotifications();
  const groups = [...notificationSection().querySelectorAll('[role="radiogroup"]')];
  assert(groups.map(g => g.getAttribute('aria-label')).join() === 'Run needs you,Failures,Provider sign-in,Quota holds,Finished without a PR,Finished runs,New intake,Intake problems,Intake promoted,Intake held,Intake needs you', 'one group per event type');
  assert(groups.every(g => [...g.querySelectorAll('[role="radio"]')].map(b => b.textContent.trim()).join() === 'Off,Whenever,Today,Now'), 'each group offers Off, Whenever, Today and Now');
  assert(chosenDelivery('Provider sign-in') === 'Now' && chosenDelivery('Finished runs') === 'Whenever' && chosenDelivery('Quota holds') === 'Today', 'the saved choices are selected');
  [...notificationSection().querySelectorAll('[role="radiogroup"][aria-label="Quota holds"] [role="radio"]')].find(b => b.textContent.trim() === 'Now').click(); await settle();
  await store.actions.save(); await mount(NOTIFICATIONS);
  assert(writes.at(-1).config.cowtail.events.quotaHold === 'now' && chosenDelivery('Quota holds') === 'Now', 'a choice survives Save and reload');
  assert(document.documentElement.scrollWidth <= innerWidth, 'the section fits the viewport');
  await mount('/settings/limits');
  assert(!notificationSection(), 'the section has its own tab, not the bottom of Limits');
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
// The bell button posts once per press and reports each outcome through the Toast.
async function notificationTest() {
  await showNotifications();
  const bell = () => notificationSection().querySelector('button[aria-label="Send a test notification"]');
  testReplies = [[200, { ok: true }], [200, { ok: false, reason: 'not-configured' }], [502, { ok: false, status: 503, message: 'Cowtail item post returned HTTP 503' }]];
  for (const [text, error] of [['Test notification sent', false], ['Phone notifications are off', false], ['Cowtail item post returned HTTP 503', true]]) {
    bell().click(); await settle();
    assert(store.notice.value?.text === text && store.notice.value.error === error && !bell().disabled, `the test button reports: ${text}`);
  }
  assert(testReplies.length === 0, 'each press posts once');
  store.message('');
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
async function milestoneStatus() {
  const at = new Date().toISOString();
  const feeds = Object.fromEntries(Object.keys(store.milestoneFeeds).map(name => [name, { mode: 'webhook', checkedAt: at }]));
  quotaStatus = { milestones: { feeds, lastEvent: null } };
  await mount('/settings/sources');
  assert(root.textContent.includes('4 of 4 healthy') && root.textContent.includes('Waiting for the first Forge run event'), 'connected feeds can be idle');
  const milestones = { feeds: { ...feeds, 'thread.needs_input': { mode: 'streaming', checkedAt: at }, 'thread.run_settled': { mode: 'retrying', error: 'T3 returned HTTP 403' }, 'pr.watch_wake': { mode: 'polling', checkedAt: at } },
    lastEvent: { name: 'pr.watch_wake', label: 'APP-1', jobId: 'run-1', transport: 'polling', receivedAt: at } };
  store.applyState({ delta: true, status: { milestones } });
  await settle();
  assert(root.textContent.includes('3 of 4 healthy') && root.textContent.includes('T3 returned HTTP 403') && root.textContent.includes('Polling') && root.textContent.includes('Streaming'), 'partial failures and fallback have distinct states');
  assert(root.querySelector('a[href="/runs/run-1"]')?.textContent === 'APP-1', 'the receipt opens the run');
  assert(store.issues.value.some(issue => issue.href === '/settings/sources'), 'feed failure reaches the issue indicator');
}
window.capacityTests = { milestoneStatus, notificationsOff, notificationChoices, notificationTest, showNotifications, epicHold, run, liveEdit, show, mount, showLabels, labelModes, settingsLayout, showModels, manualModelStatus, modelRemoval, allowances, showAllowance, showSchedule, schedule, scheduleStatus };
const labelFixture = new URLSearchParams(location.search).get('labels');
if (labelFixture === 'run') {
  try { await labelModes(); document.body.dataset.result = 'passed'; }
  catch (error) { document.body.dataset.result = 'failed'; document.body.dataset.error = error.message; }
} else if (labelFixture === 'show') await showLabels();
else await show();
