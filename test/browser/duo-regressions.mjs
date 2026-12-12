// Run against a static server for the repository's synthetic browser fixtures.
// PLAYWRIGHT_MODULE optionally names an installed Playwright module outside this repo.
import assert from "node:assert/strict";

const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const origin = process.env.FACTORY_FIXTURE_URL ?? "http://127.0.0.1:3860";
async function installRail(page) {
  // The production bridge imports /lib/ while the fixtures serve the same modules under /web/lib/.
  await page.addScriptTag({ type: "importmap", content: JSON.stringify({ imports: { "/lib/": "/web/lib/" } }) });
  await page.evaluate(() => { window.webkit = { messageHandlers: { factoryRail: { postMessage(state) { window.railItems = state.actions; window.railAttention = state.attention; } } } }; });
  await page.addScriptTag({ url: "/ios/Factory/FactoryRail.js" });
  await page.waitForFunction(() => !!window.factoryRail);
}
async function tapRail(page, name) {
  const action = await page.waitForFunction(name => window.railItems?.find(a => a.name === name && !a.disabled && a.path.startsWith(location.pathname + location.search + "#")), name);
  await page.evaluate(({ path }) => factoryRail.openAction(path), action);
}
const results = [];
for (const [name, engine] of [["Chromium", chromium], ["WebKit", webkit]]) {
  const browser = await engine.launch();
  try {
    const cases = [
      ["a failed dependency can reload its route without losing navigation", "start", "startTests", 382, async page => {
        await page.route("**/views/Projects.js", route => route.abort(), { times: 1 });
        await page.evaluate(() => startTests.show("/settings/sources"));
        await page.getByRole("alert").filter({ hasText: "Couldn’t load this page" }).waitFor();
        // A real navigation resets the browser module map. Serve the same synthetic app at the deep link.
        let reloads = 0;
        await page.route("**/settings/sources", route => {
          reloads++;
          return route.fulfill({ contentType: "text/html", body: '<link rel="stylesheet" href="/web/style.css"><div id="root"></div><script type="module">import "/test/browser/start.js"; await startTests.show("/settings/sources");</script>' });
        });
        await page.getByRole("button", { name: /Retry loading page|Reload page/ }).click();
        await page.getByText("T3 session milestones", { exact: true }).waitFor();
        assert.equal(reloads, 1);
        assert.equal(new URL(page.url()).pathname, "/settings/sources");
      }],
      ["leaving a pending import preserves the active route", "start", "startTests", 382, async page => {
        const log = page.getByRole("heading", { name: /^Log/ });
        const held = Promise.withResolvers();
        await page.route("**/views/Settings.js", route => held.resolve(route), { times: 1 });
        const request = page.waitForRequest("**/views/Settings.js");
        await page.evaluate(() => startTests.show("/settings/sources"));
        await request;
        await page.evaluate(() => startTests.show("/activity"));
        await log.waitFor();
        await (await held.promise).continue();
        await page.evaluate(() => import("/web/views/Settings.js"));
        assert.equal(await log.isVisible(), true);
        await page.evaluate(() => startTests.show("/settings/sources"));
        await page.getByRole("heading", { name: /^Settings/ }).first().waitFor();
      }],
      ["deferred views load on first visit", "start", "startTests", 1440, page => page.evaluate(() => startTests.secondaryRoutes())],
      ["sidebar icons show themed hover and keyboard hints", "start", "startTests", 1440, async page => {
        await page.evaluate(() => startTests.show("/"));
        const sidebar = page.locator(".side");
        const content = page.locator(".content");
        const before = await content.boundingBox();
        assert((await sidebar.boundingBox()).x + (await sidebar.boundingBox()).width <= before.x + 1);
        await sidebar.getByRole("button", { name: "Collapse sidebar" }).click();
        const link = sidebar.locator('a[href="/queue"]');
        await link.hover();
        const tooltip = page.getByRole("tooltip");
        await tooltip.waitFor();
        assert.equal(await tooltip.textContent(), "Queue");
        assert.equal(await link.getAttribute("title"), null);
        assert((await tooltip.boundingBox()).x >= (await link.boundingBox()).x + (await link.boundingBox()).width);
        await page.keyboard.press("Escape");
        await tooltip.waitFor({ state: "hidden" });
        await page.keyboard.press("Tab");
        await sidebar.locator('a[href="/sources"]').focus();
        await tooltip.waitFor();
        assert.equal(await tooltip.textContent(), "Sources");
        await page.keyboard.press("Escape");
        await tooltip.waitFor({ state: "hidden" });
      }],
      ["desktop pages fill the space beside the sidebar", "start", "startTests", 1920, async page => {
        for (const path of ["/controls", "/", "/queue", "/sources", "/activity"]) {
          await page.evaluate(path => startTests.show(path), path);
          const sizes = await page.locator(".content > main").evaluate(main => {
            const view = main.querySelector(".page, .now");
            return [main.clientWidth, view.getBoundingClientRect().width];
          });
          assert(sizes[0] > 1480 && Math.abs(sizes[1] - sizes[0]) < 1, path + " uses " + sizes[1] + " of " + sizes[0] + "px");
        }
      }],
      ["native dashboard leaves global controls to the Controls destination", "start", "startTests", 951, async page => {
        await page.evaluate(() => startTests.show("/"));
        const shortcut = page.locator('.side-foot a[href="/controls"]');
        assert(await shortcut.isVisible(), "website sidebar keeps its shortcut");
        await page.evaluate(() => document.documentElement.classList.add("factory-rail"));
        assert(!await page.locator(".side").isVisible());
        assert.equal(await page.locator(".content").evaluate(el => el.getBoundingClientRect().top), 0);
        await page.evaluate(() => startTests.show("/controls"));
        assert(await page.getByRole("switch", { name: "Automation" }).isVisible());
        assert(await page.getByRole("button", { name: "Start a run" }).isVisible());
      }],
      ["the native attention badge includes the owner inbox", "now", "nowTests", 382, async page => {
        await page.evaluate(() => nowTests.show());
        await installRail(page);
        await page.waitForFunction(() => window.railAttention === 4);
        await page.evaluate(() => factoryRail.navigate("/queue"));
        await page.getByRole("heading", { name: /^Queue/ }).first().waitFor();
        assert.equal(await page.evaluate(() => window.railAttention), 4);
      }],
      ["native start options stay drafts until applied and follow the active view", "session-tickets", "sessionTests", 382, async page => {
        await page.evaluate(() => sessionTests.show());
        await installRail(page);
        const action = await page.waitForFunction(() => window.railItems?.find(a => a.path.endsWith("#options")));
        const path = (await action.jsonValue()).path;
        const edit = draft => page.evaluate(([path, draft]) => factoryRail.editFilters(path, draft), [path, draft]);
        const form = await edit({});
        const values = { provider: ["codex"], limits: ["labels"] };
        assert.equal((await edit({ values })).fields[0].selected[0], "codex");
        assert.deepEqual(await edit({}), form);
        await edit({ values, apply: true });
        await page.waitForFunction(() => window.railItems.some(a => a.name.includes("Codex") && a.badge === 1));
        assert.deepEqual((await edit({})).fields[1].selected, ["labels"]);
        await page.evaluate(() => factoryRail.navigate("/runs"));
        assert.equal(await edit({ values, apply: true }), null);
      }],
      ["native composer Back keeps Now expanded", "runs", "runsTests", 382, async page => {
        await page.evaluate(() => runsTests.show("/"));
        await installRail(page);
        const working = page.locator(".now-section").filter({ has: page.getByRole("heading", { name: /^Working/ }) });
        await working.getByRole("button", { name: /more$/ }).click();
        await page.evaluate(() => factoryRail.navigate("/queue"));
        await page.getByRole("heading", { name: /^Queue/ }).first().waitFor();
        await page.evaluate(() => factoryRail.navigate("/"));
        await working.getByRole("button", { name: "Show fewer" }).waitFor();
        await page.evaluate(() => factoryRail.openAction("/start/new"));
        await page.getByRole("heading", { name: "Start a run" }).waitFor();
        await page.evaluate(() => factoryRail.back());
        await working.waitFor();
        assert(await working.getByRole("button", { name: "Show fewer" }).isVisible());
      }],
      ["Storage restores ordinary navigation but honors a run's cleanup query", "cleanup", "cleanupTests", 382, async page => {
        const visit = path => page.evaluate(async path => (await import("/web/lib/router.js")).navigate(path), path);
        const inUse = page.getByRole("radio", { name: /^In use/ });
        const rows = page.locator(".cleanup-row");
        await inUse.click();
        await page.waitForFunction(() => document.querySelectorAll(".cleanup-row").length === 1);
        for (const path of ["/cleanup", "/cleanup?query=job-6"]) {
          await visit("/controls");
          await page.getByRole("heading", { name: "Controls" }).waitFor();
          await visit(path);
          await rows.first().waitFor();
          assert.equal(await rows.count(), 1);
          if (path === "/cleanup") assert.equal(await inUse.getAttribute("aria-checked"), "true");
          else assert.equal(await rows.locator(".cleanup-open").getAttribute("aria-label"), "Details /workspace/worktrees/example-6");
        }
      }],
      ["switching tabs from a run restores its filtered list and row", "runs", "runsTests", 382, async page => {
        const address = "/runs?state=all&q=APP-&projects=p";
        await page.evaluate(path => runsTests.show(path), address);
        await installRail(page);
        const row = page.locator('.runs-list a[href="/runs/run-20"]');
        const top = await row.evaluate(link => {
          link.scrollIntoView({ block: "center" });
          return link.getBoundingClientRect().top;
        });
        assert(await page.evaluate(() => scrollY > 0));
        await row.tap();
        await page.waitForURL("**/runs/run-20");
        await page.evaluate(() => factoryRail.navigate("/queue"));
        await page.locator(".queue").first().waitFor();
        await page.evaluate(() => factoryRail.navigate("/runs"));
        await row.waitFor();
        const url = new URL(page.url());
        assert.equal(url.pathname + url.search, address);
        await page.waitForFunction(y => {
          const link = document.querySelector('.runs-list a[href="/runs/run-20"]');
          return link && Math.abs(link.getBoundingClientRect().top - y) <= 1;
        }, top);
        assert.equal(await page.locator(".runs-list .filter-chips button").count(), 2);
      }],
      ["native composer Back restores the filtered Runs list", "runs", "runsTests", 382, async page => {
        await page.evaluate(() => runsTests.showLong());
        await installRail(page);
        const finished = page.getByRole("radio", { name: /^Finished/ });
        await finished.click();
        await tapRail(page, "Filter");
        const query = page.getByRole("textbox", { name: "Find a ticket" });
        await query.fill("APP-1");
        await query.press("Enter");
        await page.waitForFunction(() => window.railItems?.find(a => a.name === "Filter")?.badge === 1);
        await page.getByRole("button", { name: /^Show 100 more/ }).click();
        const links = page.locator(".runs-list a.next-ticket");
        assert.equal(await links.count(), 200);
        await page.evaluate(() => factoryRail.openAction("/start/new"));
        await page.getByRole("heading", { name: "Start a run" }).waitFor();
        await page.evaluate(() => factoryRail.back());
        await finished.waitFor();
        assert.equal(await finished.getAttribute("aria-checked"), "true");
        assert.equal(await links.count(), 200);
        await tapRail(page, "Filter");
        assert.equal(await query.inputValue(), "APP-1");
      }],
      ["native filter draft previews choices and applies to its originating list", "session-tickets", "sessionTests", 382, async page => {
        await page.evaluate(() => sessionTests.show());
        await installRail(page);
        const action = await page.waitForFunction(() => window.railItems?.find(a => a.name === "Filter" && a.nativeFilters));
        let path = (await action.jsonValue()).path;
        const edit = draft => page.evaluate(([path, draft]) => factoryRail.editFilters(path, draft), [path, draft]);
        const form = await edit({});
        const field = (form, key) => form.fields.find(f => f.key === key);
        const project = field(form, "projects").options.find(o => o.title === "Example");
        assert(project && field(form, "sessions") && field(form, "order"));
        const values = { projects: [project.id], order: ["oldest"] };
        const preview = await edit({ values, text: "APP-2" });
        assert.deepEqual(field(preview, "projects").selected, [project.id]);
        assert.deepEqual(field(await edit({}), "projects").selected, []);
        await edit({ values, text: "APP-2", apply: true });
        const applied = await page.waitForFunction(() => window.railItems.find(a => a.name === "Filter" && a.badge === 2));
        assert.equal(await edit({}), null, "the old scope is withdrawn when the applied URL changes");
        path = (await applied.jsonValue()).path;
        assert.equal((await edit({})).text, "APP-2");
        assert.deepEqual(field(await edit({}), "order").selected, ["oldest"]);
        assert.equal(await page.getByRole("dialog", { name: "Filters" }).count(), 0);
        await page.evaluate(() => factoryRail.navigate("/"));
        await page.locator(".now-head").waitFor();
        await page.evaluate(() => factoryRail.navigate("/queue"));
        await page.waitForFunction(path => window.railItems?.some(a => a.path === path), path);
        assert.equal((await edit({})).text, "APP-2");
        assert.deepEqual(field(await edit({}), "projects").selected, [project.id]);
        assert.deepEqual(field(await edit({}), "order").selected, ["oldest"]);
        await page.getByRole("radio", { name: /^Reports/ }).click();
        assert.equal(await edit({ values, text: "stale", apply: true }), null);
      }],
      ["rail selection follows the Queue view", "session-tickets", "sessionTests", 382, async page => {
        await page.evaluate(() => sessionTests.show());
        await installRail(page);
        await tapRail(page, "Select tickets");
        assert(await page.getByRole("button", { name: "Run selected tickets" }).isVisible());
        await tapRail(page, "Done selecting tickets");
        await page.getByRole("radio", { name: /^Reports/ }).click();
        await tapRail(page, "Select tickets");
        await page.waitForFunction(() => window.railItems?.some(a => a.name === "Done selecting tickets" && a.path.includes("reports")));
        await page.getByRole("radio", { name: /^Up next/ }).click();
        await page.waitForFunction(() => window.railItems?.some(a => a.name === "Filter") && !window.railItems.some(a => a.name.includes("selecting") || a.name === "Select tickets"));
      }],
      ["rail opens the selected run's T3 thread", "runs", "runsTests", 382, async page => {
        await page.evaluate(() => runsTests.show("/runs/run-1"));
        await installRail(page);
        const opened = page.waitForRequest(req => new URL(req.url()).pathname === "/api/threads/th1/open");
        await page.route("**/api/threads/th1/open", route => route.fulfill({ status: 204 }));
        await tapRail(page, "Open in T3 Code");
        await opened;
      }],
      ["disconnected Controls resumes in place", "start", "startTests", 382, async page => {
        await page.evaluate(async () => {
          await startTests.show("/controls");
          const store = await import("/web/lib/store.js");
          store.subscribe();
          window.dispatchEvent(new Event("offline"));
        });
        const outage = page.getByRole("dialog", { name: "Factory is unreachable" });
        await outage.waitFor();
        await page.keyboard.press("Escape");
        assert(await outage.isVisible());
        await outage.getByRole("button", { name: "Retry connection" }).click();
        await outage.waitFor({ state: "hidden" });
        assert.equal(new URL(page.url()).pathname, "/controls");
      }],
      ["compact Runs states fit the list", "runs", "runsTests", 382, async page => {
        await page.evaluate(() => runsTests.show("/runs"));
        const group = page.getByRole("radiogroup", { name: "State" });
        assert(await group.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await group.getByRole("radio", { name: /^All/ }).tap();
        assert.equal(await group.getByRole("radio", { checked: true }).innerText().then(t => t.split(/\s/)[0]), "All");
      }],
      ["touch navigation through Controls", "start", "startTests", 382, async page => {
        await page.locator(".tabbar").getByRole("link", { name: "Controls" }).tap();
        await page.getByRole("navigation", { name: "Factory controls" }).getByRole("link", { name: "Log" }).tap();
        await page.waitForURL("**/activity");
        assert.match(await page.locator("main h1").innerText(), /^Log/);
        assert.equal(await page.locator('.tabbar a[aria-current="location"]').textContent(), "Controls");
      }],
      ["a left swipe reveals the existing move action without dispatching", "queue", "queueTests", 382, async page => {
        await page.evaluate(() => queueTests.showOrder());
        const ticket = page.locator(".queued .queued-run .chain-row").filter({ hasText: "APP-30" });
        const move = page.getByRole("button", { name: "Move APP-30 to the top" });
        assert.equal(await move.isVisible(), false);
        await ticket.evaluate(row => {
          for (const [type, x] of [["touchstart", 210], ["touchmove", 125], ["touchend", 125]]) {
            const event = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: 90 }] });
            row.dispatchEvent(event);
          }
        });
        await move.waitFor();
        assert.equal(await page.locator(".operation").count(), 0);
        assert.equal(await page.locator("dialog:modal").count(), 0);
      }],
      ["fold with a selected ticket", "ticket", "ticketTests", 382, async page => {
        await page.evaluate(async () => { await ticketTests.show("/queue"); await ticketTests.open("APP-1"); });
        await installRail(page);
        const panel = page.locator("dialog.ticket-panel[open]");
        for (const [width, height, split] of [[669, 867, true], [385, 571, false], [951, 585, true]]) {
          await page.setViewportSize({ width, height });
          await page.waitForFunction(split => {
            const d = document.querySelector("dialog.ticket-panel[open]");
            return d && d.matches(":modal") !== split && (split === d.classList.contains("split-panel"));
          }, split);
          assert.equal(await panel.getAttribute("aria-label"), "APP-1");
          assert.equal(await panel.getByRole("button", { name: "Close", exact: true }).isVisible(), split);
          assert(await panel.getByRole("radio", { name: "Runs" }).isVisible());
          if (split) {
            const row = page.locator(".next:has(.next-ticket[aria-current=true])");
            const bounds = await row.boundingBox();
            assert(bounds.x + bounds.width <= (await panel.boundingBox()).x + 1,
              "the entire selected row, including its actions, fits beside detail");
          }
        }
      }],
      ["landscape header fits", "start", "startTests", 951, async page => {
        await page.evaluate(() => startTests.show("/"));
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "landscape header stays inside the viewport");
      }],
      ["touch header controls", "start", "startTests", 382, async page => {
        await page.evaluate(() => startTests.show("/"));
        assert(await page.evaluate(() => { const controls = [...document.querySelectorAll(".top .right button, .tabbar a, .tabbar button")]; return controls.length >= 6 && controls.every(el => el.offsetWidth >= 44 && el.offsetHeight >= 44); }), "top bar and tab bar controls have 44px touch targets");
      }],
      ["medium provider columns", "start", "startTests", 951, async page => {
        await page.evaluate(() => startTests.show("/"));
        assert(await page.evaluate(() => { const rows = [...document.querySelectorAll(".machine")]; return rows.length === 3 && rows.every(row => row.getBoundingClientRect().top === rows[0].getBoundingClientRect().top); }), "provider meters share a row when the medium viewport fits them");
      }],
      ["compact ticket actions", "session-tickets", "sessionTests", 850, page => page.evaluate(() => sessionTests.rowHeight())],
      ["collapsed search and IME", "session-tickets", "sessionTests", 850, page => page.evaluate(() => sessionTests.density())],
      ["bounded unsaved changes", "start", "startTests", 382, async page => {
        await page.evaluate(async () => { const store = await import("/web/lib/store.js"); store.set(["pollSeconds"], 90); });
        await page.waitForSelector(".save-bar");
        await page.evaluate(() => { document.querySelector(".save-bar > span").textContent = "1200 unsaved changes"; });
        assert(await page.evaluate(() => { const r = document.querySelector(".save-bar").getBoundingClientRect(); return r.left >= 16 && r.right <= innerWidth - 16; }), "unsaved changes stay inside phone gutters");
      }],
      ["one current page", "start", "startTests", 382, async page => {
        await page.evaluate(() => startTests.show("/"));
        assert.equal(await page.locator('.shell [aria-current="page"]').count(), 1, "only one navigation link is the current page");
      }],
      ["accessible connection text", "start", "startTests", 382, async page => {
        assert(await page.evaluate(() => { const live = document.querySelector('.top [role="status"]'), text = live.querySelector(".conn-label") ?? live, style = getComputedStyle(text); return !!live.textContent.trim() && style.display !== "none" && style.visibility !== "hidden"; }), "compact connection status remains readable live-region text");
      }],
      ["native Search Enter", "session-tickets", "sessionTests", 850, async page => {
        assert.equal(await page.getByRole("button", { name: /^Filter runs/ }).count(), 1, "Search is available on demand");
        await page.getByRole("button", { name: /^Filter runs/ }).click();
        await page.getByRole("textbox", { name: "Find a ticket", exact: true }).fill("APP-2");
        await page.keyboard.press("Enter");
        // Match the fixture's normal effect-settlement pause, without waiting for the fix's outcome.
        await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 60)));
        assert.equal(await page.locator("input.search").count(), 0, "Enter closes Search once without reopening it");
      }],
    ];
    // The Queue page's three ticket views share one head; at each width, heads with the same layout must agree in height.
    // At 951px only the Session tickets fixture mounts the sidebar, which narrows its page to the phone head.
    const heads = {};
    for (const width of [360, 382, 385, 594, 669, 951]) for (const [fixture, api] of [["queue", "queueTests"], ["session-tickets", "sessionTests"], ["triage", "triageTests"]]) {
      cases.push([`${fixture} phone header`, fixture, api, width, async page => {
        const result = await page.evaluate(api => window[api].phoneHeader(), api);
        assert(result.coarse, "phone header check ran with touch input");
        const same = heads[`${width} ${result.narrow}`] ??= [];
        same.push(result.height);
        assert(Math.max(...same) - Math.min(...same) <= 1, `list page heads share one height at ${width}px: ${same.join(", ")}`);
      }]);
    }
    // Foldable poses with touch input; the fixture itself checks three-digit counts and overflow.
    for (const width of [360, 382, 385, 594, 669, 951]) cases.push(["Epics tab", "queue", "queueTests", width, async page => {
      assert((await page.evaluate(() => queueTests.epics())).coarse, "Epics check ran with touch input");
    }]);
    // Held rows and the ticket panel keep their icon-only Investigate in T3 button usable at every pose.
    for (const width of [360, 382, 385, 594, 669, 951]) cases.push(["Investigate in T3", "queue", "queueTests", width, async page => {
      assert((await page.evaluate(() => queueTests.investigate())).coarse, "Investigate check ran with touch input");
    }]);
    for (const [width, height] of [[382, 580], [594, 368], [385, 571], [669, 867], [951, 585]]) cases.push([
      "workspace project selection", "projects", "projectsTests", width, page => page.evaluate(() => projectsTests.workspaces()), height,
    ]);
    for (const [test, fixture, api, width, run, height = 800] of cases) {
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: true });
      const page = await context.newPage();
      try {
        await page.goto(`${origin}/test/browser/${fixture}.html`);
        await page.waitForFunction(api => !!window[api], api);
        const coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
        assert(coarse, "touch emulation must activate pointer: coarse");
        await run(page);
        results.push({ browser: name, test, width, coarse, passed: true });
      } catch (error) {
        results.push({ browser: name, test, width, passed: false, error: error.message });
        process.exitCode = 1;
      } finally {
        await context.close();
      }
      console.log(JSON.stringify(results.at(-1)));
    }
  } finally {
    await browser.close();
  }
}
