import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createFactoryWeb, webConfigSchema } from "../src/web.ts";

test("web controls require pairing, reject cross-origin requests and deduplicate dispatches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-web-"));
  const secret = "a".repeat(64),
    config = webConfigSchema.parse({
      publicOrigin: "https://factory.example.test",
      host: "192.168.10.25",
    });
  const calls: { args: string[]; input: unknown }[] = [];
  let finish: (value: any) => void = () => {};
  let ticketKeyRevision: string | undefined;
  const server = createFactoryWeb({
    config,
    secret,
    dataDir: dir,
    readState: () => ({ config: { enabled: false }, status: { jobs: [], ticketKeyRevision } }),
    threadLink: async (id) => `t3code://threads/environment/${encodeURIComponent(id)}`,
    run: async (args, input) => {
      calls.push({ args, input });
      if (args[0] === "dispatch")
        return new Promise((resolve) => {
          finish = resolve;
        });
      if (args[0] === "epic") return args[1] === "epic-404" ? { code: 1, data: { notFound: true } } : args[1] === "epic-500" ? { code: 1, data: { message: "Private diagnostics" } } : { code: 0, data: { id: args[1], title: "Fixture Epic" } };
      if (args[0] === "ticket") return args[1] === "APP-404" ? { code: 1, data: { notFound: true, message: "Ticket not found" } } : args[1] === "APP-500" ? { code: 1, data: { message: "Kanvil connection failed" } } : { code: 0, data: { key: args[1], title: "Fixture ticket" } };
      return { code: 0, data: { ok: true } };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const headers = {
    Host: "factory.example.test",
    Origin: "https://factory.example.test",
    "Content-Type": "application/json",
  };
  const request = (path: string, options: RequestInit = {}) =>
    new Promise<Response>((resolve, reject) => {
      const req = httpRequest(
        url + path,
        {
          method: options.method ?? "GET",
          headers: {
            ...headers,
            ...(options.headers as Record<string, string>),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode,
                headers: Object.fromEntries(
                  Object.entries(res.headers)
                    .filter(([, value]) => value !== undefined)
                    .map(([key, value]) => [
                      key,
                      Array.isArray(value) ? value.join(",") : String(value),
                    ]),
                ),
              }),
            ),
          );
        },
      );
      req.on("error", reject);
      req.end(options.body as string | undefined);
    });
  try {
    for (const path of ['/start?ticket=APP-123', '/start', '/start?ticket=bad']) {
      assert.equal((await request(path)).status, 200, 'launch GET serves only the app shell');
    }
    assert.equal(calls.length, 0, 'launch GETs cannot dispatch');
    assert.equal((await request("/api/state")).status, 401);
    assert.equal((await request('/api/threads/mcp%3Athread/open')).status, 401, 'thread links require authentication');
    assert.equal((await request("/api/tickets/APP-8")).status, 401, "ticket reads require authentication");
    assert.equal((await request("/api/epics/epic-1")).status, 401, "Epic reads require authentication too");
    assert.ok(!calls.some((c) => c.args[0] === "ticket"), "an unauthenticated ticket read never reaches the scheduler");
    assert.equal((await request("/api/pair", { method: "POST" })).status, 401);
    assert.equal(
      (await request("/api/state", { headers: { Host: "attacker.example" } }))
        .status,
      403,
    );
    const pair = await (
      await request("/api/pair", {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}` },
      })
    ).json();
    const code = new URLSearchParams(new URL(pair.url).hash.slice(1)).get(
      "pair",
    );
    const signed = await request("/api/session", {
      method: "POST",
      body: JSON.stringify({ code }),
    });
    assert.equal(signed.status, 200);
    const setCookie = signed.headers.get("set-cookie")!;
    const opened = await request('/api/threads/mcp%3Athread%2Fwith%20%25/open', { headers: { Cookie: setCookie.split(';')[0] } });
    assert.equal(opened.status, 302);
    assert.equal(opened.headers.get('location'), 't3code://threads/environment/mcp%3Athread%2Fwith%20%25');
    assert.equal(opened.headers.get('cache-control'), 'no-store');
    assert.equal(calls.length, 0, 'resolving a thread link never dispatches');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Secure/);
    const cookie = setCookie.split(";")[0];
    assert.equal(
      (
        await request("/api/state", {
          headers: {
            Cookie: cookie,
            Host: "192.168.10.25:3848",
            Origin: "http://192.168.10.25:3848",
          },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await request("/api/session", {
          method: "POST",
          body: JSON.stringify({ code }),
        })
      ).status,
      401,
      "pairing is single use",
    );
    assert.equal(
      (await request("/api/state", { headers: { Cookie: cookie } })).status,
      200,
    );
    assert.equal(
      (
        await request("/api/state", {
          headers: { Cookie: cookie + "tampered" },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await request("/api/enabled", {
          method: "POST",
          headers: { Cookie: cookie, Origin: "https://attacker.example" },
          body: '{"enabled":true}',
        })
      ).status,
      403,
    );
    assert.equal(calls.length, 0);
    assert.equal(
      (
        await request("/api/enabled", {
          method: "POST",
          headers: { Cookie: cookie },
          body: '{"enabled":false}',
        })
      ).status,
      200,
    );
    assert.deepEqual(calls.at(-1)?.args, ["pause"]);
    assert.equal(
      (
        await request("/api/upstream/enabled", {
          method: "POST",
          headers: { Cookie: cookie },
          body: '{"enabled":true}',
        })
      ).status,
      200,
    );
    assert.deepEqual(calls.at(-1)?.args, ["upstream-resume"], "the reviews switch edits only upstream.enabled");
    assert.equal(
      (
        await request("/api/triage/enabled", {
          method: "POST",
          headers: { Cookie: cookie },
          body: '{"enabled":false}',
        })
      ).status,
      200,
    );
    assert.deepEqual(calls.at(-1)?.args, ["triage-pause"], "the triage switch edits only triage.enabled");
    assert.equal((await request("/api/triage/run", { method: "POST", headers: { Cookie: cookie, Origin: "https://attacker.example" }, body: "{}" })).status, 403);
    assert.equal((await request("/api/triage/run", { method: "POST", headers: { Cookie: cookie }, body: "{}" })).status, 200);
    assert.deepEqual(calls.at(-1)?.args, ["triage-run"], "Triage now asks the scheduler for one forced pass");
    assert.equal((await request("/api/triage/reports/t-6/close", { method: "POST", headers: { Cookie: cookie, Origin: "https://attacker.example" }, body: "{}" })).status, 403);
    assert.equal((await request("/api/triage/reports/t-6/retry", { method: "POST", headers: { Cookie: cookie }, body: "{}" })).status, 200);
    assert.deepEqual(calls.at(-1)?.args, ["triage-retry", "t-6"], "the owner's decision on a report names the report and the action");
    assert.equal((await request("/api/triage/reports/t-6/promote", { method: "POST", headers: { Cookie: cookie }, body: '{"override":true}' })).status, 200);
    assert.deepEqual(calls.at(-1)?.args, ["triage-promote", "t-6", "--override-limits"], "making a ticket of a report is the owner's third decision, and carries the page's override");
    assert.equal((await request("/api/plans/p-1/overrides", { method: "POST", headers: { Cookie: cookie }, body: '{"overrideLimits":["reserve","labels"]}' })).status, 200);
    assert.deepEqual(calls.at(-1)?.args, ["plan-override", "p-1", "--override", "reserve,labels"], "a running plan's overrides go to the scheduler by plan");
    assert.equal((await request("/api/plans/p-1/overrides", { method: "POST", headers: { Cookie: cookie }, body: '{"overrideLimits":[]}' })).status, 200);
    assert.deepEqual(calls.at(-1)?.args, ["plan-override", "p-1"], "an empty list respects every limit");
    assert.notEqual((await request("/api/plans/p-1/overrides", { method: "POST", headers: { Cookie: cookie }, body: '{"overrideLimits":["everything"]}' })).status, 200, "an unknown limit is refused");
    assert.equal(calls.at(-1)?.args.length, 2, "and never reaches the scheduler");
    assert.equal((await request("/api/plans/order", { method: "POST", headers: { Cookie: cookie }, body: '{"ids":["p-2","p-1"]}' })).status, 200);
    assert.deepEqual(calls.at(-1)?.args, ["plan-order", "p-2", "p-1"], "the owner's queue order goes to the scheduler as plan IDs");
    assert.notEqual((await request("/api/plans/order", { method: "POST", headers: { Cookie: cookie }, body: '{"ids":["--model"]}' })).status, 200, "an ID that could read as a flag is refused");
    assert.equal(calls.at(-1)?.args[0], "plan-order", "and never reaches the scheduler");
    assert.equal((await request("/api/plans/p-1/dismiss", { method: "POST", headers: { Cookie: cookie }, body: '{"taskId":"t-9"}' })).status, 200);
    assert.deepEqual(calls.at(-1)?.args, ["plan-dismiss", "p-1", "t-9"], "dismissing a plan ticket forwards the plan and ticket IDs");
    assert.notEqual((await request("/api/plans/p-1/dismiss", { method: "POST", headers: { Cookie: cookie }, body: '{"taskId":"--reset"}' })).status, 200, "a flag-like taskId is refused");
    assert.equal(calls.at(-1)?.args[0], "plan-dismiss", "and never reaches the scheduler");
    assert.equal((await request("/api/triage/reports/t-6/delete", { method: "POST", headers: { Cookie: cookie }, body: "{}" })).status, 404, "only retry, promote and close are decisions");
    const read = await request("/api/tickets/app-8", { headers: { Cookie: cookie } });
    assert.equal(read.status, 200);
    assert.deepEqual(await read.json(), { key: "APP-8", title: "Fixture ticket" }, "the ticket read returns the scheduler's allowlisted detail");
    assert.deepEqual(calls.at(-1)?.args, ["ticket", "APP-8"], "the key is normalised before it reaches the scheduler");
    assert.equal((await request("/api/tickets/APP-404", { headers: { Cookie: cookie } })).status, 404, "an unknown ticket or project is not found");
    const failed = await request("/api/tickets/APP-500", { headers: { Cookie: cookie } });
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), { message: "Could not read the ticket" }, "a failed read does not relay the scheduler's diagnostics");
    const ticketReads = calls.filter((c) => c.args[0] === "ticket").length;
    for (const bad of ["/api/tickets/APP", "/api/tickets/APP-8/extra", "/api/tickets/..%2Fstate", "/api/tickets/APP-8%20--chain"]) assert.equal((await request(bad, { headers: { Cookie: cookie } })).status, 404, `${bad} is not a ticket key`);
    assert.equal(calls.filter((c) => c.args[0] === "ticket").length, ticketReads, "a malformed key never reaches the scheduler");
    const epicRead = await request("/api/epics/epic-1", { headers: { Cookie: cookie } });
    assert.equal(epicRead.status, 200);
    assert.deepEqual(await epicRead.json(), { id: "epic-1", title: "Fixture Epic" });
    assert.deepEqual(calls.at(-1)?.args, ["epic", "epic-1"], "an Epic read never dispatches a ticket");
    assert.equal((await request("/api/epics/epic-404", { headers: { Cookie: cookie } })).status, 404);
    const epicFailure = await request("/api/epics/epic-500", { headers: { Cookie: cookie } });
    assert.equal(epicFailure.status, 502);
    assert.deepEqual(await epicFailure.json(), { message: "Could not read the Epic" });
    const epicReads = calls.filter((call) => call.args[0] === "epic").length;
    for (const bad of ["/api/epics/--dispatch", "/api/epics/epic-1/extra", "/api/epics/..%2Fstate"]) assert.equal((await request(bad, { headers: { Cookie: cookie } })).status, 404);
    assert.equal(calls.filter((call) => call.args[0] === "epic").length, epicReads);
    const id = randomUUID(),
      input = { ticket: "app-8", model: "astra", overrideLimits: true };
    const dispatch = () =>
      request("/api/dispatch", {
        method: "POST",
        headers: { Cookie: cookie, "Idempotency-Key": id },
        body: JSON.stringify(input),
      });
    assert.equal((await dispatch()).status, 202);
    assert.equal((await dispatch()).status, 200);
    assert.equal(calls.filter((c) => c.args[0] === "dispatch").length, 1);
    assert.deepEqual(calls.at(-1)?.args, [
      "dispatch",
      "--request-id", id,
      "--model",
      "astra",
      "--ticket",
      "APP-8",
      "--override-limits",
    ]);
    assert.equal(
      (
        await request("/api/dispatch", {
          method: "POST",
          headers: { Cookie: cookie, "Idempotency-Key": id },
          body: JSON.stringify({ ...input, ticket: "APP-9" }),
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await request("/api/dispatch", {
          method: "POST",
          headers: { Cookie: cookie, "Idempotency-Key": randomUUID() },
          body: JSON.stringify({ model: "astra;touch /tmp/no", ticket: "" }),
        })
      ).status,
      400,
    );
    assert.equal((await request("/api/dispatch", {
      method: "POST", headers: { Cookie: cookie, "Idempotency-Key": id },
      body: JSON.stringify({ ...input, chain: "all" }),
    })).status, 409, "a chain choice is a new request, not an idempotency replay");
    assert.equal((await request("/api/dispatch", {
      method: "POST", headers: { Cookie: cookie, "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ model: "astra", allowMissingReadyLabel: true }),
    })).status, 400, "obsolete label-waiver input is rejected");
    const finishFirst = finish, secondId = randomUUID();
    const secondInput = { ticket: "APP-9", model: "auto", provider: "codex", overrideLimits: ["labels", "providers"] };
    const second = () => request("/api/dispatch", {
      method: "POST", headers: { Cookie: cookie, "Idempotency-Key": secondId }, body: JSON.stringify(secondInput),
    });
    assert.equal((await second()).status, 202);
    assert.equal((await second()).status, 200, "each request ID deduplicates independently");
    assert.equal(calls.filter(c => c.args[0] === "dispatch").length, 2);
    assert.deepEqual(calls.at(-1)!.args.slice(-2), ["--override", "labels,providers"], "a partial override names each limit, including provider capacity");
    finish({ code: 1, data: { reason: "quota-exhausted", ticket: "APP-9" } });
    const operation = async (requestId: string) => (await request(`/api/operations/${requestId}`, { headers: { Cookie: cookie } })).json();
    assert.equal((await operation(secondId)).result.data.ticket, "APP-9");
    assert.equal((await operation(id)).state, "running", "settling B must not overwrite A");
    finishFirst({ code: 0, data: { reason: "dispatched", ticket: "APP-8" } });
    const result = await (
      await request(`/api/operations/${id}`, { headers: { Cookie: cookie } })
    ).json();
    assert.equal(result.state, "done");
    assert.equal(result.result.data.ticket, "APP-8");
    const epicId = randomUUID();
    assert.equal((await request("/api/dispatch", { method: "POST", headers: { Cookie: cookie, "Idempotency-Key": epicId }, body: JSON.stringify({ epic: "epic-1", model: "opus", overrideLimits: ["idle"] }) })).status, 202);
    assert.deepEqual(calls.at(-1)!.args, ["dispatch", "--request-id", epicId, "--model", "opus", "--epic", "epic-1", "--override", "idle"], "an Epic start uses the existing request flow and options");
    finish({ code: 0, data: { reason: "plan-started" } });
    for (const other of [{ ticket: "APP-1" }, { chain: "all" }, { upstream: "up/stable" }]) assert.equal((await request("/api/dispatch", { method: "POST", headers: { Cookie: cookie, "Idempotency-Key": randomUUID() }, body: JSON.stringify({ epic: "epic-1", model: "auto", ...other }) })).status, 400, "an Epic start stands alone");
    const reviewId = randomUUID(), reviewInput = { upstream: "UP/Stable", model: "auto", overrideLimits: true };
    const review = (input = reviewInput) => request("/api/dispatch", { method: "POST", headers: { Cookie: cookie, "Idempotency-Key": reviewId }, body: JSON.stringify(input) });
    assert.equal((await review()).status, 202);
    assert.deepEqual(calls.at(-1)!.args, ["dispatch", "--request-id", reviewId, "--model", "auto", "--upstream", "up/stable", "--override-limits"]);
    assert.equal((await review()).status, 200, "review request IDs deduplicate");
    assert.equal((await request("/api/dispatch", { method: "POST", headers: { Cookie: cookie, "Idempotency-Key": randomUUID() }, body: JSON.stringify({ ...reviewInput, ticket: "APP-1" }) })).status, 400, "review cannot include a ticket");
    assert.equal((await review({ ...reviewInput, upstream: "up/other" })).status, 409, "one ID cannot change review target");
    finish({ code: 1, data: { reason: "upstream-not-due" } });
    const reconcileId = randomUUID(), reconcile = (key: string, body: unknown) => request(`/api/tickets/${key}/reconcile`, {
      method: "POST", headers: { Cookie: cookie, "Idempotency-Key": reconcileId }, body: JSON.stringify(body),
    });
    assert.equal((await reconcile("app-8", { model: "auto", overrideLimits: ["idle"] })).status, 202);
    assert.deepEqual(calls.at(-1)?.args, ["dispatch", "--request-id", reconcileId, "--model", "auto", "--reconcile", "APP-8", "--override", "idle"], "a reconcile request names its ticket from the address");
    assert.equal((await request(`/api/operations/${reconcileId}`, { headers: { Cookie: cookie } })).status, 200, "a reconcile request is an operation like any start");
    assert.equal((await reconcile("app-8", { model: "auto", overrideLimits: ["idle"], chain: "all" })).status, 400, "a reconcile run takes no chain");
    finish({ code: 1, data: { reason: "reconcile-not-needed" } });
    assert.equal(
      (
        await request("/api/operations/not-a-uuid", {
          headers: { Cookie: cookie },
        })
      ).status,
      400,
    );
    ticketKeyRevision = "restored-keys";
    const beforeCutoverChecks = calls.length;
    for (const revision of [undefined, "previous-keys"]) {
      const staleId = randomUUID();
      const stale = await request("/api/dispatch", {
        method: "POST", headers: { Cookie: cookie, "Idempotency-Key": staleId },
        body: JSON.stringify({ ...input, ticketKeyRevision: revision }),
      });
      assert.equal(stale.status, 202);
      const rejected = await stale.json() as any;
      assert.equal(rejected.state, "done");
      assert.equal(rejected.result.data.reason, "ticket-keys-changed");
      assert.equal(rejected.result.data.notLaunched, true);
      const persisted = await request(`/api/operations/${staleId}`, { headers: { Cookie: cookie } });
      assert.equal((await persisted.json() as any).result.data.reason, "ticket-keys-changed");
    }
    assert.equal(calls.length, beforeCutoverChecks, "old browser requests never reach dispatch");
    const fresh = await request("/api/dispatch", {
      method: "POST", headers: { Cookie: cookie, "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ ...input, ticketKeyRevision }),
    });
    assert.equal(fresh.status, 202);
    assert.equal(calls.length, beforeCutoverChecks + 1);
    finish({ code: 1, data: { reason: "no-eligible-ticket" } });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("web binding accepts the requested private LAN address but rejects public HTTP exposure", () => {
  assert.equal(
    webConfigSchema.parse({
      host: "192.168.10.25",
      publicOrigin: "http://192.168.10.25:3848",
    }).host,
    "192.168.10.25",
  );
  assert.throws(() => webConfigSchema.parse({ host: "0.0.0.0" }));
  assert.throws(() =>
    webConfigSchema.parse({ publicOrigin: "http://factory.example.test" }),
  );
  assert.throws(() =>
    webConfigSchema.parse({
      publicOrigin: "https://factory.example.test/path",
    }),
  );
});

// One server over a temporary web directory whose files carry a fixed whole-second mtime.
async function staticFixture(run: (get: (path: string, headers?: Record<string, string>) => Promise<{ status: number; headers: Record<string, string>; body: Buffer }>, assets: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "factory-static-")), assets = join(dir, "web"), mtime = new Date("2026-01-01T00:00:00Z");
  const files: Record<string, string | Buffer> = {
    "index.html": "<!doctype html>",
    "app.js": "export {}",
    "vendor/lib.js": "export const v = 1",
    "fonts/face.woff2": Buffer.from("wOF2fixture"),
    "icon.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  };
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(assets, name, ".."), { recursive: true });
    writeFileSync(join(assets, name), body);
    utimesSync(join(assets, name), mtime, mtime);
  }
  const server = createFactoryWeb({
    config: webConfigSchema.parse({ publicOrigin: "https://factory.example.test" }),
    secret: "a".repeat(64),
    dataDir: dir,
    readState: () => ({}),
    assetDir: assets,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const get = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, string>; body: Buffer }>((resolve, reject) => {
      const req = httpRequest(`http://127.0.0.1:${address.port}${path}`, { headers: { Host: "factory.example.test", ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers as Record<string, string>, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });
  try {
    await run(get, assets);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

test("static files carry a content ETag and answer a matching If-None-Match with 304", () =>
  staticFixture(async (get) => {
    for (const [path, cache] of [["/app.js", "no-cache"], ["/icon.png", "no-cache"], ["/vendor/lib.js", "max-age=86400"], ["/fonts/face.woff2", "max-age=86400"]]) {
      const first = await get(path);
      assert.equal(first.status, 200, path);
      assert.match(first.headers.etag ?? "", /^"[\w-]+"$/, `${path} carries a strong ETag`);
      assert.equal(first.headers["cache-control"], cache, path);
      // If-None-Match compares weakly, and a list matches on any member.
      for (const tag of [first.headers.etag, `W/${first.headers.etag}`, `"other", ${first.headers.etag}`]) {
        const again = await get(path, { "If-None-Match": tag });
        assert.equal(again.status, 304, `${path} with If-None-Match ${tag}`);
        assert.equal(again.body.length, 0, `${path} 304 has no body`);
        assert.equal(again.headers["cache-control"], cache, `${path} 304 keeps its Cache-Control`);
        assert.equal(again.headers.etag, first.headers.etag);
        assert.equal(again.headers["x-content-type-options"], "nosniff", "304 keeps the security headers");
        assert.match(again.headers["content-security-policy"] ?? "", /default-src 'self'/);
      }
      assert.equal((await get(path, { "If-None-Match": '"stale"' })).status, 200, `${path} with a stale tag is sent in full`);
    }
    assert.equal((await get("/missing.js")).status, 404, "an unknown file is still not found");
    assert.equal((await get("/app.js", { Host: "attacker.example" })).status, 403, "a rejected host still cannot read static files");
  }));

test("the page names its stylesheet by content, so a changed stylesheet is a new address and a new page", () =>
  staticFixture(async (get, assets) => {
    const page = join(assets, "index.html"), sheet = join(assets, "style.css"), at = new Date("2026-01-01T00:00:00Z");
    writeFileSync(page, '<link rel="stylesheet" href="/style.css" />');
    writeFileSync(sheet, "a{}"); utimesSync(sheet, at, at);
    const first = await get("/queue"), link = /href="(\/style\.css\?v=[\w-]+)"/.exec(first.body.toString())?.[1];
    assert.ok(link, `the page links a versioned stylesheet: ${first.body}`);
    assert.equal((await get(link)).body.toString(), "a{}", "the versioned address serves the stylesheet");
    writeFileSync(sheet, "b{}"); utimesSync(sheet, new Date(at.getTime() + 60_000), new Date(at.getTime() + 60_000));
    const second = await get("/queue", { "If-None-Match": first.headers.etag });
    assert.equal(second.status, 200, "a page whose stylesheet changed is not answered with 304");
    assert.notEqual(/href="([^"]+)"/.exec(second.body.toString())?.[1], link);
  }));

test("an unchanged static file is served from memory and a changed one is read again with a new ETag", () =>
  staticFixture(async (get, assets) => {
    const app = join(assets, "app.js"), first = await get("/app.js"), { mtime } = statSync(app);
    assert.equal(first.body.toString(), "export {}");
    // Same size and mtime, different bytes: only a fresh disk read could see them.
    writeFileSync(app, "export []");
    utimesSync(app, mtime, mtime);
    const cached = await get("/app.js");
    assert.equal(cached.body.toString(), "export {}", "a second request for an unchanged file does not read it again");
    assert.equal(cached.headers.etag, first.headers.etag);
    writeFileSync(app, "export const changed = true");
    utimesSync(app, new Date(mtime.getTime() + 60_000), new Date(mtime.getTime() + 60_000));
    const changed = await get("/app.js", { "If-None-Match": first.headers.etag });
    assert.equal(changed.status, 200, "a changed file answers the old tag in full");
    assert.equal(changed.body.toString(), "export const changed = true");
    assert.notEqual(changed.headers.etag, first.headers.etag);
    assert.equal((await get("/app.js", { "If-None-Match": changed.headers.etag })).status, 304);
  }));
