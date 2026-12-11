// Installed at document end on the configured Factory origin. Reuse the live
// router and store so switching native tabs keeps one page and one event stream.
(async () => {
  const router = await import(new URL("/lib/router.js", location.origin).href);
  const { authenticated, dashboard, jobs, issues, unavailable } = await import(new URL("/lib/store.js", location.origin).href);
  const { theme } = await import(new URL("/lib/theme.js", location.origin).href);
  const tabs = router.TABS.map(([path, name]) => ({ path, name }));
  const more = router.NAV.flatMap(([, rows]) => rows)
    .filter(([path]) => !tabs.some(tab => tab.path === path))
    .map(([path, name]) => ({ path, name }));
  const controls = tabs.find(tab => tab.path === "/controls");
  if (controls) document.documentElement.classList.add("factory-rail");
  const send = window.webkit.messageHandlers.factoryRail;
  const style = new CSSStyleSheet();
  style.replaceSync(`
    .shell.phone { padding-bottom: 0 }
    .shell .tabbar, .shell .side nav, .shell .side-head > button { display: none }
    .shell:not(.phone) { display: flex; flex-direction: column }
    .shell:not(.phone) > .side {
      position: static; flex-direction: row; align-items: center; height: auto;
      padding: var(--space-2) var(--gutter-left); border: 0; overflow: visible
    }
    .shell .side-run, .shell.rail .side-run, .shell.rail .auto { flex-direction: row }
    .shell .side-foot { position: static; padding: 0; margin: 0 0 0 auto }
    .shell > .content { flex: 1 }
  `);
  const accountButton = () => document.querySelector('.tabbar button, .side-foot button[aria-label="More"]');
  const pageActions = () => controls && authenticated.value && !unavailable?.value
    && !router.ticketPanel.value && !router.epicPanel.value && !document.querySelector("dialog:modal")
    ? [...(router.RAIL_ACTIONS?.[router.route.value.path] ?? []),
       ...(router.railCommands?.value ?? []).filter(action => action.scope === location.pathname + location.search)]
    : [];
  let queued = false;
  function refresh() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const path = router.route.value.path;
      const selected = tabs.find(tab => tab.path === path || (tab.path !== "/" && path.startsWith(tab.path + "/")));
      const ticket = router.ticketPanel.value, epic = router.epicPanel.value;
      send.postMessage({ signedIn: authenticated.value === true, tabs, more,
        actions: pageActions().map(({ path, name, symbol, value, badge, disabled, editFilters }) => ({ path, name, symbol, value, nativeFilters: !!editFilters, badge: badge ?? 0, disabled: !!disabled })),
        tab: selected?.path ?? history.state?.railParent ?? (path.startsWith("/start") ? "/" : controls?.path ?? "/"),
        attention: dashboard?.value.needs.length, waiting: jobs.value.filter(job => job.state === "waiting").length, issues: issues.value.length, title: ticket || (epic ? "Epic" : ""),
        appearance: theme.value.appearance, hasOptions: Boolean(accountButton()),
        back: Boolean(ticket || epic || router.route.value.page === "/runs/:id" || (!selected && path !== "/")),
      });
    });
  }
  window.factoryRail = {
    navigate(path) {
      if ([...tabs, ...more].some(item => item.path === path)) (router.visitTab ?? router.navigate)(path);
    },
    openAction(path) {
      const action = pageActions().find(item => item.path === path);
      if (!action || action.disabled) return;
      if (action.invoke) action.invoke();
      else router.navigate(path);
    },
    editFilters(path, draft) {
      const command = pageActions().find(item => item.path === path);
      return !command?.disabled && command?.editFilters ? command.editFilters(draft) : null;
    },
    account() { accountButton()?.click(); },
    back() {
      // A direct detail link has no parent entry. Close to its own page.
      if (router.ticketPanel.value || router.epicPanel.value) {
        const ticket = Boolean(router.ticketPanel.value);
        if (history.state?.[ticket ? "ticketPanel" : "epicPanel"]) history.back();
        else (ticket ? router.closeTicket : router.closeEpic)();
      } else if (history.state?.railParent) {
        history.back();
      } else if (router.route.value.page === "/runs/:id") {
        if (router.backFromRun) router.backFromRun();
        else router.navigate("/runs");
      }
      else router.navigate(controls && more.some(item => router.route.value.path.startsWith(item.path)) ? controls.path : "/");
    }
  };
  // Keep the web navigation available if the deployed router cannot be loaded.
  if (controls && router.nativeOptionsEnabled) router.nativeOptionsEnabled.value = true;
  if (controls && router.nativeFiltersEnabled) router.nativeFiltersEnabled.value = true;
  if (controls && router.railCommandsEnabled) router.railCommandsEnabled.value = true;
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, style];
  addEventListener("resize", refresh);
  document.addEventListener("toggle", refresh, true);
  const root = document.getElementById("root");
  if (root) new MutationObserver(refresh).observe(root, { childList: true });
  for (const signal of [theme, authenticated, dashboard, jobs, issues, unavailable, router.railCommands, router.route, router.ticketPanel, router.epicPanel]) signal?.subscribe(refresh);
})();
