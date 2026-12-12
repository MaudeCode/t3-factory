import { cleanupOperationState, githubRepoPattern } from '../web/lib/format.js';
import { readOperation, saveOperation, type Operation } from './operations.ts';
import { cleanupRequestSchema } from './cleanup.ts';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomBytes, createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  renameSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeMilestones } from "./runtime.ts";
import { oidcSchema, type createOidc } from "./oidc.ts";
import { handleHttpMcp } from "./mcp.ts";
import { TokenError, type Tokens } from "./tokens.ts";
import { overrideLimitsSchema, dispatchProviderSchema, type Config } from "./config.ts";
import { spawn } from "node:child_process";
import { z } from "zod";

const privateAddress = (host: string) =>
  /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host) &&
  /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) &&
  host.split(".").every((n) => Number(n) <= 255);
export const webConfigSchema = z
  .object({
    host: z
      .string()
      .refine(privateAddress, "Bind to a loopback or private LAN address")
      .default("127.0.0.1"),
    port: z.number().int().min(1024).max(65535).default(3848),
    publicOrigin: z.url().default("http://127.0.0.1:3848"),
  })
  .strict()
  .refine((c) => {
    const url = new URL(c.publicOrigin);
    return (
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          (privateAddress(url.hostname) ||
            ["localhost", "[::1]"].includes(url.hostname))))
    );
  }, "The address must be HTTPS, or HTTP on your private network");
type WebConfig = z.infer<typeof webConfigSchema>;
type Result = { code: number; data: any };
// The CLI's spelling of a set of overridden limits; none means every limit is respected.
const overrideFlags = (limits: z.infer<typeof overrideLimitsSchema> | undefined) => limits === true ? ["--override-limits"] : limits && limits.length ? ["--override", limits.join(",")] : [];
const dispatchSchema = z
  .object({
    ticket: z
      .string()
      .trim()
      .regex(/^(?:[A-Za-z0-9]+-\d+)?$/)
      .default(""),
    model: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .default("auto"),
    overrideLimits: overrideLimitsSchema.default(true),
    provider: dispatchProviderSchema.optional(),
    chain: z.enum(["first", "all"]).optional(),
    ticketKeyRevision: z.string().min(1).optional(),
    upstream: z.string().trim().regex(githubRepoPattern).transform(repo => repo.toLowerCase()).optional(),
    epic: z.string().regex(/^\w[\w-]{0,63}$/).optional(),
    // Set by POST /api/tickets/:key/reconcile, which names the ticket in its address.
    reconcile: z.literal(true).optional(),
  })
  .strict()
  .refine(input => !input.reconcile || (!!input.ticket && !input.chain && !input.upstream && !input.epic), "A reconcile run names one ticket and nothing else")
  .refine(input => !input.upstream || (!input.ticket && !input.chain), "An upstream review cannot include ticket options")
  .refine(input => !input.epic || (!input.ticket && !input.chain && !input.upstream), "An Epic start cannot include ticket, chain or upstream options")
  .refine(input => !input.provider || input.model === "auto", "A provider choice requires automatic model selection");
const requestId = z.string().uuid();
// Toggle endpoints and the CLI commands for [off, on].
const toggles: Record<string, [string, string]> = {
  "/api/enabled": ["pause", "resume"],
  "/api/queue/enabled": ["queue-pause", "queue-resume"],
  "/api/upstream/enabled": ["upstream-pause", "upstream-resume"],
  "/api/repair/enabled": ["repair-pause", "repair-resume"],
  "/api/triage/enabled": ["triage-pause", "triage-resume"],
};

export function runFactory(args: string[], input?: unknown): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./main.ts", import.meta.url)), ...args],
      {
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let output = "",
      size = 0,
      exceeded = false;
    const append = (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4_000_000) {
        exceeded = true;
        child.kill();
      } else output += chunk.toString();
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      child.kill();
    }, 180_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (exceeded)
        return reject(
          new Error(
            "Factory response exceeded the size limit; check its status before retrying",
          ),
        );
      let data: any;
      try {
        data = JSON.parse(output);
      } catch {
        for (const line of output.trim().split("\n").toReversed()) {
          try {
            data = JSON.parse(line);
            break;
          } catch {}
        }
      }
      resolve({
        code: code ?? 1,
        data: data ?? {
          message:
            output.trim().slice(-1200) ||
            "Factory command ended without a response. Check status before retrying.",
        },
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  });
}

function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
const hasJsonBody = (req: IncomingMessage) =>
  req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() === "application/json";
function saveJSON(path: string, data: unknown) {
  writeFileSync(`${path}.tmp`, JSON.stringify(data), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
// Status sections a page gets only once it asks: in `with=` on the stream and the state read, or alone in `fields=`.
const ON_DEMAND = ["epics", "upNext", "sessionTickets"];
const sectionSet = (value: string | null) => {
  const names = value ? value.split(",") : [];
  return names.every(name => ON_DEMAND.includes(name)) ? new Set(names) : undefined;
};
// Session tickets without their rows: enough for the shell's problem list and the Sources count.
const light = (section: unknown) => {
  const s = section as { at?: unknown; error?: unknown; rows?: unknown[] } | null | undefined;
  return s ? { at: s.at ?? null, error: s.error ?? null, total: s.rows?.length ?? 0 } : null;
};
// A status, or a delta of one, as a page holding `held` sees it.
function narrow(status: Record<string, unknown>, held: Set<string>) {
  const part = { ...status };
  for (const name of ON_DEMAND) {
    if (held.has(name) || !Object.hasOwn(part, name)) continue;
    if (name === "sessionTickets") part[name] = light(part[name]);
    else delete part[name];
  }
  return part;
}
function shown<T extends { status?: object }>(state: T, held: Set<string>) {
  return state.status ? { ...state, status: narrow(state.status as Record<string, unknown>, held) } : state;
}
export function createFactoryWeb(options: {
  config: WebConfig;
  secret: string;
  // Served only where the public origin is HTTPS or loopback; `tokens` authenticate its clients.
  mcp?: { config: () => Config };
  tokens?: Tokens;
  milestone?: NonNullable<ReturnType<typeof runtimeMilestones.open>>["receive"];
  oidc?: Awaited<ReturnType<typeof createOidc>>;
  dataDir: string;
  readState: () => { status?: object; config?: object; now?: string; version?: unknown; [key: string]: unknown };
  // `after` is a cursor in milliseconds: only jobs changed later, with the newest change they cover.
  history?: (after?: number, taskId?: string) => unknown;
  cleanupInventory?: (input: Extract<import("./cleanup.ts").CleanupRequest, { type: "inventory" }>) => unknown;
  report?: (id: string) => unknown;
  threadLink?: (id: string) => Promise<string>;
  watch?: (notify: () => void) => () => void;
  run?: typeof runFactory;
  assetDir?: string;
  now?: () => number;
}) {
  const { config, secret, dataDir } = options,
    run = options.run ?? runFactory,
    now = options.now ?? Date.now;
  const origin = new URL(config.publicOrigin).origin,
    localOrigin = `http://127.0.0.1:${config.port}`;
  const allowedOrigins = [
    ...new Set([
      origin,
      localOrigin,
      `http://${config.host}:${config.port}`,
      `http://localhost:${config.port}`,
    ]),
  ];
  const assets =
    options.assetDir ?? fileURLToPath(new URL("../web/", import.meta.url));
  // Static files by name, refreshed when their mtime or size changes on disk.
  const staticFiles = new Map<string, { mtime: number; size: number; body: Buffer; etag: string }>();
  const staticFile = (file: string) => {
    const stat = statSync(join(assets, file), { throwIfNoEntry: false });
    if (!stat?.isFile()) return undefined;
    let cached = staticFiles.get(file);
    if (cached?.mtime !== stat.mtimeMs || cached.size !== stat.size) {
      const body = readFileSync(join(assets, file));
      cached = { mtime: stat.mtimeMs, size: stat.size, body, etag: `"${createHash("sha256").update(body).digest("base64url")}"` };
      staticFiles.set(file, cached);
    }
    return cached;
  };
  const pairs = new Map<string, number>(),
    attempts = new Map<string, { count: number; until: number }>();
  const operations = join(dataDir, "web-requests");
  mkdirSync(operations, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(operations).filter((n) =>
    /^[a-f0-9-]{36}\.json$/.test(n),
  )) {
    const file = join(operations, name),
      saved = JSON.parse(readFileSync(file, "utf8")) as Operation;
    if (saved.state === "running" && !saved.command)
      saveJSON(file, {
        ...saved,
        state: "uncertain",
        result: {
          code: 1,
          data: {
            message:
              "Web server restarted during an operation. Inspect its result before submitting another request.",
          },
        },
      });
  }
  // Subscribers share a baseline, including joiners; the next publish brings all clients forward.
  // Each stream holds the on-demand sections its page asked for; the rest of the status goes to every page.
  const streams = new Map<(data?: string) => void, Set<string>>();
  const metaStreams = new WeakSet<Set<string>>();
  let previous: ReturnType<typeof options.readState> | undefined;
  let pushTimer: NodeJS.Timeout | undefined, stopWatching: (() => void) | undefined;
  const readState = () => { try { return options.readState(); } catch { return undefined; } };
  const changed = (before: unknown, after: unknown) => before !== after && JSON.stringify(before) !== JSON.stringify(after);
  const publish = (state: ReturnType<typeof options.readState>) => {
    const before = previous;
    previous = state;
    if (!before) {
      for (const [push, held] of streams) push(JSON.stringify(shown(state, held)));
      return;
    }
    const old = (before.status ?? {}) as Record<string, unknown>, next = (state.status ?? {}) as Record<string, unknown>;
    const prior = old.sessionTickets as { rows?: unknown[] } | undefined;
    const current = next.sessionTickets as { rows?: unknown[] } | undefined;
    const sameRows = !!prior?.rows && !!current?.rows && !changed(prior.rows, current.rows);
    const status = Object.fromEntries([...new Set([...Object.keys(old), ...Object.keys(next)])]
      .filter(key => key !== "at" && (key === "sessionTickets" && sameRows
        ? changed(light(prior), light(current)) : changed(old[key], next[key]))).map(key => [key, next[key] ?? null]));
    const config = changed(before.config, state.config) ? state.config : undefined;
    const version = before.version !== state.version ? state.version : undefined;
    if (!Object.keys(status).length && !config && version === undefined) return;
    // One frame per set of held sections, shared by every stream that holds that set.
    const frames = new Map<string, string | undefined>();
    for (const [push, held] of streams) {
      const compact = sameRows && metaStreams.has(held) && Object.hasOwn(status, "sessionTickets");
      const key = [...held].sort().join() + (compact ? ":meta" : "");
      if (!frames.has(key)) {
        const part = narrow(status, held);
        if (!held.has("sessionTickets") && Object.hasOwn(part, "sessionTickets") && !changed(light(old.sessionTickets), part.sessionTickets)) delete part.sessionTickets;
        const sessionMeta = compact ? light(current) : undefined;
        if (compact) delete part.sessionTickets;
        frames.set(key, sessionMeta || Object.keys(part).length || config || version !== undefined ? JSON.stringify({ delta: true, status: part, sessionMeta, config, version, now: state.now }) : undefined);
      }
      push(frames.get(key));
    }
  };
  const notify = () => {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = undefined;
      const state = streams.size ? readState() : undefined;
      if (state) publish(state);
    }, 150);
  };
  const unsubscribe = (push: (data?: string) => void) => {
    streams.delete(push);
    if (!streams.size) {
      stopWatching?.();
      stopWatching = undefined;
      clearTimeout(pushTimer);
      pushTimer = undefined;
      previous = undefined;
    }
  };
  const sign = (value: string) =>
    createHmac("sha256", secret).update(value).digest("base64url");
  const authenticated = (req: IncomingMessage) => {
    const cookie = req.headers.cookie
      ?.split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith("factory_session="))
      ?.slice(16);
    if (!cookie || cookie.length > 300) return false;
    const [expires, nonce, signature] = cookie.split(".");
    return (
      !!signature &&
      /^\d+$/.test(expires) &&
      Number(expires) > now() &&
      Number(expires) <= now() + 31 * 86_400_000 &&
      equal(sign(`${expires}.${nonce}`), signature)
    );
  };
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const rawBody = async (req: IncomingMessage) => {
    if (!hasJsonBody(req))
      throw new Error("Expected application/json");
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > 512_000) throw new Error("Request is too large");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
  const body = async (req: IncomingMessage) => JSON.parse((await rawBody(req)).toString() || "{}");
  let settingsBusy = false;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    const host = req.headers.host ?? "";
    if (!allowedOrigins.some((value) => new URL(value).host === host))
      return json(res, 403, { message: "Host is not allowed" });
    const address = new URL(req.url ?? "/", localOrigin), path = address.pathname;
    const admin =
      !options.oidc &&
      equal(req.headers.authorization ?? "", `Bearer ${secret}`);
    const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    try {
      if (path === "/mcp") {
        if (!options.mcp || !options.tokens) return json(res, 404, { message: "Not found" });
        if (req.headers.origin !== undefined && !allowedOrigins.includes(req.headers.origin))
          return json(res, 403, { message: "Origin is not allowed" });
        const token = bearer && options.tokens.authenticate(bearer);
        if (!token) {
          res.setHeader("WWW-Authenticate", 'Bearer realm="t3-factory-mcp"');
          return json(res, 401, { message: "A Factory API token is required" });
        }
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST");
          return json(res, 405, { message: "Use POST for Factory MCP" });
        }
        if (!hasJsonBody(req))
          return json(res, 415, { message: "Expected application/json" });
        const reply = await handleHttpMcp(dataDir, req.headers, (await rawBody(req)).toString(), options.mcp.config, token.permissions);
        if (reply.status === 202) {
          res.writeHead(202);
          return res.end();
        }
        return json(res, reply.status, reply.body);
      }
      // An API token works only at /mcp: it opens no session, page or owner API, so it cannot manage tokens.
      if (bearer?.startsWith("t3f_"))
        return json(res, 403, { message: "Factory API tokens work only at /mcp" });
      if (path === runtimeMilestones.path && req.method === "POST" && options.milestone) {
        const reply = options.milestone(req.headers, await rawBody(req));
        return json(res, reply.status, reply.body);
      }
      if (path === "/api/auth" && req.method === "GET")
        return json(res, 200, {
          mode: options.oidc ? "oidc" : "pairing",
          loginUrl: `${origin}/auth/login`,
          nativeHandoff: Boolean(options.oidc),
        });
      if (options.oidc && path === "/auth/login" && req.method === "GET")
        return await options.oidc.login(req, res);
      if (options.oidc && path === "/auth/callback" && req.method === "GET") {
        try {
          await options.oidc.callback(req, res);
        } catch {
          res.writeHead(302, { Location: "/?auth_error=denied" });
          res.end();
        }
        return;
      }
      if (
        options.oidc &&
        (path === "/api/pair" ||
          (path === "/api/session" && req.method === "POST"))
      )
        return json(res, 403, {
          message: "Pairing is disabled. Sign in with SSO.",
        });
      if (
        req.method === "POST" &&
        !admin &&
        !allowedOrigins.includes(req.headers.origin ?? "")
      )
        return json(res, 403, { message: "Origin is not allowed" });
      if (options.oidc && path === "/api/auth/native/exchange" && req.method === "POST") {
        if (req.headers.origin !== origin || host !== new URL(origin).host ||
            !options.oidc.exchange(await body(req), res))
          return json(res, 403, { message: "App sign-in expired or invalid. Sign in again." });
        return;
      }
      if (path === "/api/pair" && req.method === "POST") {
        if (!admin)
          return json(res, 401, {
            message: "Pairing must be started from the Mac",
          });
        for (const [code, expiry] of pairs)
          if (expiry <= now()) pairs.delete(code);
        if (pairs.size >= 10)
          return json(res, 429, { message: "Too many pending pairing links" });
        const code = randomBytes(24).toString("base64url");
        pairs.set(code, now() + 10 * 60_000);
        return json(res, 200, {
          url: `${origin}/#pair=${code}`,
          expiresInSeconds: 600,
        });
      }
      if (path === "/api/session" && req.method === "POST") {
        const ip = req.socket.remoteAddress ?? "unknown",
          attempt = attempts.get(ip);
        if (attempt && attempt.until > now() && attempt.count >= 10)
          return json(res, 429, {
            message: "Too many attempts. Try again in a minute.",
          });
        const { code } = z
          .object({ code: z.string().max(100) })
          .strict()
          .parse(await body(req));
        const expiry = pairs.get(code);
        pairs.delete(code);
        if (!expiry || expiry <= now()) {
          if (attempts.size > 1000) attempts.clear();
          attempts.set(ip, {
            count: attempt && attempt.until > now() ? attempt.count + 1 : 1,
            until: now() + 60_000,
          });
          return json(res, 401, {
            message:
              "Pairing link is invalid or expired. Create another from your Mac.",
          });
        }
        const value = `${now() + 30 * 86_400_000}.${randomBytes(18).toString("base64url")}`;
        const secure = req.headers.origin?.startsWith("https:")
          ? "; Secure"
          : "";
        res.setHeader(
          "Set-Cookie",
          `factory_session=${value}.${sign(value)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}`,
        );
        return json(res, 200, { ok: true });
      }
      if (path.startsWith("/api/")) {
        const tokenPath = options.tokens && path.match(/^\/api\/tokens(?:\/([\w-]{1,64})(\/regenerate)?)?$/);
        if (
          !(tokenPath && admin) &&
          !(options.oidc
            ? await options.oidc.authenticated(req)
            : authenticated(req))
        )
          return json(res, 401, {
            message: options.oidc
              ? "Sign in to control the factory"
              : "Pair this device to control the factory",
          });
        if (path === "/api/session" && req.method === "DELETE") {
          if (!allowedOrigins.includes(req.headers.origin ?? ""))
            return json(res, 403, { message: "Origin is not allowed" });
          res.setHeader(
            "Set-Cookie",
            "factory_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
          );
          options.oidc?.logout(req, res);
          return json(res, 200, { ok: true });
        }
        // Only the owner manages tokens: a signed-in session or, in pairing mode, the admin bearer.
        if (tokenPath && options.tokens) {
          const [, id, regenerate] = tokenPath, tokens = options.tokens;
          if (req.method !== "GET" && !admin && !allowedOrigins.includes(req.headers.origin ?? ""))
            return json(res, 403, { message: "Origin is not allowed" });
          try {
            if (!id && req.method === "GET") return json(res, 200, tokens.list());
            if (!id && req.method === "POST") return json(res, 201, tokens.create(await body(req)));
            const missing = () => json(res, 404, { message: "Token not found" });
            if (id && regenerate && req.method === "POST") { const made = tokens.regenerate(id); return made ? json(res, 200, made) : missing(); }
            if (id && !regenerate && req.method === "PUT") { const token = tokens.update(id, await body(req)); return token ? json(res, 200, { token }) : missing(); }
            if (id && !regenerate && req.method === "DELETE") {
              if (!tokens.revoke(id)) return missing();
              res.writeHead(204);
              return res.end();
            }
          } catch (error) {
            if (error instanceof TokenError) return json(res, 400, { message: error.message, fields: error.fields });
            throw error;
          }
          return json(res, 405, { message: "Method not allowed" });
        }
        const query = address.searchParams;
        if (path === "/api/state" && req.method === "GET") {
          const state = options.readState(), fields = query.has("fields") && sectionSet(query.get("fields")), held = query.has("with") && sectionSet(query.get("with"));
          if (fields === undefined || held === undefined) return json(res, 400, { message: `Sections are ${ON_DEMAND.join(", ")}` });
          if (fields) return json(res, 200, { status: Object.fromEntries([...fields].map(name => [name, (state.status as Record<string, unknown> | undefined)?.[name] ?? null])), now: state.now });
          return json(res, 200, held ? shown(state, held) : state);
        }
        if (path === "/api/events" && req.method === "GET") {
          const held = sectionSet(query.get("with"));
          if (!held) return json(res, 400, { message: `Sections are ${ON_DEMAND.join(", ")}` });
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
          const push = (data?: string) => { try { if (data) res.write(`event: state\ndata: ${data}\n\n`); } catch { unsubscribe(push); } };
          const heartbeat = setInterval(() => res.write("event: heartbeat\ndata: {}\n\n"), 25_000);
          const state = previous ?? readState();
          if (state) { previous = state; push(JSON.stringify(shown(state, held))); }
          if (held.has("sessionTickets") && query.get("sessionMeta") === "1") metaStreams.add(held);
          streams.set(push, held);
          stopWatching ??= options.watch?.(notify);
          req.on("close", () => { unsubscribe(push); clearInterval(heartbeat); });
          return;
        }
        if (path === "/api/history" && req.method === "GET") {
          const after = query.get("after"), task = query.get("taskId");
          if (task !== null && (after !== null || !task.trim() || task.length > 256 || query.getAll("taskId").length !== 1))
            return json(res, 400, { message: "Use one task ID or a history cursor." });
          if (after === null) return json(res, 200, options.history?.(undefined, task ?? undefined) ?? []);
          const cursor = z.iso.datetime({ offset: true }).safeParse(after);
          if (!cursor.success) return json(res, 400, { message: "after must be an ISO time" });
          return json(res, 200, options.history?.(Date.parse(cursor.data)) ?? { jobs: [], cursor: after });
        }
        const thread = path.match(/^\/api\/threads\/([^/]{1,2048})\/open$/);
        if (thread && req.method === "GET" && options.threadLink) {
          const href = await options.threadLink(decodeURIComponent(thread[1]));
          res.writeHead(302, { Location: href, "Cache-Control": "no-store" });
          return res.end();
        }
        const job = path.match(/^\/api\/jobs\/([\w-]{1,64})\/(report|stop)$/);
        if (job && job[2] === "report" && req.method === "GET") {
          const detail = options.report?.(job[1]);
          return detail ? json(res, 200, detail) : json(res, 404, { message: "Run not found" });
        }
        if (job && job[2] === "stop" && req.method === "POST") {
          const result = await run(["job-stop", job[1]]);
          return json(res, result.code ? 409 : 200, result.data);
        }
        const session = path.match(/^\/api\/session-tickets\/([\w-]{1,64})\/dismiss$/);
        if (session && req.method === "POST") {
          const result = await run(["session-dismiss", session[1]]);
          return json(res, result.code ? 409 : 200, result.data);
        }
        if (path === "/api/triage/run" && req.method === "POST") {
          const result = await run(["triage-run"]);
          return json(res, result.code ? 409 : 200, result.data);
        }
        // The scheduler owns workspace/project allowlists; this boundary shapes record IDs and errors.
        const record = path.match(/^\/api\/(tickets|epics)\/(\w[\w-]{0,63})$/);
        if (record && req.method === "GET" && (record[1] === "epics" || /^[A-Za-z0-9]{1,32}-\d{1,9}$/.test(record[2]))) {
          const epic = record[1] === "epics", noun = epic ? "Epic" : "Ticket";
          const result = await run([epic ? "epic" : "ticket", epic ? record[2] : record[2].toUpperCase()]);
          const data = result.data as { notFound?: boolean } | undefined;
          return json(res, result.code === 0 ? 200 : data?.notFound ? 404 : 502, result.code === 0 ? data : { message: data?.notFound ? `${noun} not found` : `Could not read the ${epic ? "Epic" : "ticket"}` });
        }
        const report = path.match(/^\/api\/triage\/reports\/([\w-]{1,64})\/(retry|close|promote)$/);
        if (report && req.method === "POST") {
          const { override } = z.object({ override: z.boolean().optional() }).parse(await body(req));
          const result = await run([`triage-${report[2]}`, report[1], ...override ? ["--override-limits"] : []]);
          return json(res, result.code ? 409 : 200, result.data);
        }
        const plan = path.match(/^\/api\/plans\/([\w-]{1,64})\/cancel$/);
        if (plan && req.method === "POST") {
          const result = await run(["plan-cancel", plan[1]]);
          return json(res, result.code ? 409 : 200, result.data);
        }
        const planDismiss = path.match(/^\/api\/plans\/(\w[\w-]{0,63})\/dismiss$/);
        if (planDismiss && req.method === "POST") {
          const { taskId } = z.object({ taskId: z.string().regex(/^\w[\w-]{0,63}$/) }).strict().parse(await body(req));
          const result = await run(["plan-dismiss", planDismiss[1], taskId]);
          return json(res, result.code ? 409 : 200, result.data);
        }
        if (path === "/api/plans/order" && req.method === "POST") {
          const { ids } = z.object({ ids: z.array(z.string().regex(/^\w[\w-]{0,63}$/)).min(1).max(200) }).strict().parse(await body(req));
          const result = await run(["plan-order", ...ids]);
          return json(res, result.code ? 409 : 200, result.data);
        }
        const limits = path.match(/^\/api\/plans\/([\w-]{1,64})\/overrides$/);
        if (limits && req.method === "POST") {
          const { overrideLimits } = z.object({ overrideLimits: overrideLimitsSchema }).strict().parse(await body(req));
          const result = await run(["plan-override", limits[1], ...overrideFlags(overrideLimits)]);
          return json(res, result.code ? 409 : 200, result.data);
        }
        if (path === "/api/cowtail/test" && req.method === "POST") {
          const result = await run(["cowtail-test"]);
          return json(res, result.code ? 502 : 200, result.data);
        }
        if ((path === "/api/models" || path === "/api/sources") && req.method === "GET") {
          const result = await run([path === "/api/models" ? "model-catalog" : "sources"]);
          return json(res, result.code ? 503 : 200, result.data);
        }
        if (
          (path === "/api/config" && req.method === "POST") ||
          (Object.hasOwn(toggles, path) && req.method === "POST")
        ) {
          const input = await body(req);
          if (settingsBusy)
            return json(res, 409, {
              message: "Another settings change is being saved. Try again.",
            });
          settingsBusy = true;
          try {
            const result =
              path === "/api/config"
                ? await run(["config-save"], input)
                : await run([
                    toggles[path][
                      z.object({ enabled: z.boolean() }).strict().parse(input)
                        .enabled
                        ? 1
                        : 0
                    ],
                  ]);
            return json(
              res,
              result.code ? 409 : 200,
              result.code ? result.data : { ok: true },
            );
          } finally {
            settingsBusy = false;
          }
        }
        if (path === "/api/cleanup" && req.method === "GET") {
          const query = new URL(req.url!, localOrigin).searchParams;
          const input = cleanupRequestSchema.parse({ type: "inventory", ...query.has("refresh") ? { refresh: z.enum(["true", "false"]).parse(query.get("refresh")) === "true" } : {}, offset: Number(query.get("offset") ?? 0), limit: Number(query.get("limit") ?? 50), ...Object.fromEntries(["query", "repository", "ownership", "state", "view", "sort", "inspectionId"].filter(k => query.has(k)).map(k => [k, query.get(k)])) });
          const result = options.cleanupInventory
            ? { code: 0, data: options.cleanupInventory(input as Extract<import("./cleanup.ts").CleanupRequest, { type: "inventory" }>) }
            : await run(["cleanup"], input);
          if (!result.code && query.get("actions") === "0" && result.data && typeof result.data === "object") {
            const { actions, ...page } = result.data as Record<string, unknown>;
            return json(res, 200, page);
          }
          return json(res, result.code ? 503 : 200, result.data);
        }
        if (path === "/api/cleanup/cancel" && req.method === "POST") {
          const { inspectionId } = z.object({ inspectionId: z.uuid() }).strict().parse(await body(req));
          const result = await run(["cleanup-cancel", inspectionId]);
          return json(res, result.code ? 409 : 200, result.data);
        }
        if ((path === "/api/cleanup/inspect" || path === "/api/cleanup/review") && req.method === "POST") {
          const input = cleanupRequestSchema.parse({ ...z.record(z.string(), z.unknown()).parse(await body(req)), type: path.endsWith("review") ? "review" : "inspect" });
          const result = await run(["cleanup"], input);
          return json(res, result.code ? 409 : 200, result.data);
        }
        const reconcileKey = path.match(/^\/api\/tickets\/([A-Za-z0-9]{1,32}-\d{1,9})\/reconcile$/)?.[1];
        if ((path === "/api/dispatch" || reconcileKey || path === "/api/cleanup/actions") && req.method === "POST") {
          const cleanup = path === "/api/cleanup/actions", id = requestId.parse(req.headers["idempotency-key"]),
            input = cleanup ? cleanupRequestSchema.parse({ ...z.record(z.string(), z.unknown()).parse(await body(req)), id })
              : dispatchSchema.parse(reconcileKey ? { ...z.record(z.string(), z.unknown()).parse(await body(req)), ticket: reconcileKey, reconcile: true } : await body(req));
          if (cleanup && !["retry", "remove", "force"].includes((input as any).type)) return json(res, 400, { message: "Expected a cleanup action" });
          const file = join(operations, `${id}.json`);
          if (existsSync(file)) {
            const previous = JSON.parse(
              readFileSync(file, "utf8"),
            ) as Operation;
            if (JSON.stringify(previous.input) !== JSON.stringify(input))
              return json(res, 409, {
                message: "Request ID already belongs to another operation",
              });
            return json(res, 200, previous);
          }
          const operation: Operation = {
            id,
            input,
            state: "running",
            createdAt: new Date(now()).toISOString(),
          };
          const dispatch = input as z.infer<typeof dispatchSchema>;
          const revision = (options.readState() as { status?: { ticketKeyRevision?: string } }).status?.ticketKeyRevision;
          if (!cleanup && dispatch.ticket && revision && dispatch.ticketKeyRevision !== revision) {
            operation.state = "done";
            operation.result = { code: 1, data: { reason: "ticket-keys-changed", notLaunched: true, message: "Ticket numbers changed. Reload Factory and select the ticket again." } };
            saveOperation(dataDir, operation);
            return json(res, 202, operation);
          }
          writeFileSync(file, JSON.stringify(operation), {
            flag: "wx",
            mode: 0o600,
          });
          const args = cleanup ? ["cleanup", `web-session:${sign(req.headers.cookie ?? "").slice(0, 16)}`] : [
            "dispatch",
            "--request-id", id,
            "--model",
            dispatch.model,
            ...(dispatch.provider ? ["--provider", dispatch.provider] : []),
            ...(dispatch.ticket ? [dispatch.reconcile ? "--reconcile" : "--ticket", dispatch.ticket.toUpperCase()] : []),
            ...(dispatch.upstream ? ["--upstream", dispatch.upstream] : []),
            ...(dispatch.epic ? ["--epic", dispatch.epic] : []),
            ...overrideFlags(dispatch.overrideLimits),
            ...(dispatch.chain ? ["--chain", dispatch.chain] : []),
          ];
          const finish = (result: Result) => {
            const current = readOperation(dataDir, id) ?? operation;
            // A lost control response can precede the scheduler's eventual result. Never overwrite that result.
            if (current.command) {
              if (current.state === "running" && result.data?.uncertain) saveOperation(dataDir, { ...current, state: "uncertain", result });
              return;
            }
            saveOperation(dataDir, { ...current, state: cleanup ? cleanupOperationState(result) : result.data?.uncertain ? "uncertain" : "done", result });
          };
          void run(args, cleanup ? input : undefined).then(finish).catch(() => finish({ code: 1, data: {
            uncertain: true, message: "Operation response was lost. Inspect its result before submitting another request.",
          } }));
          return json(res, 202, operation);
        }
        if (path.startsWith("/api/operations/") && req.method === "GET") {
          const id = requestId.parse(path.slice("/api/operations/".length)),
            file = join(operations, `${id}.json`);
          return existsSync(file)
            ? json(res, 200, JSON.parse(readFileSync(file, "utf8")))
            : json(res, 404, { message: "Dispatch request not found" });
        }
        return json(res, 404, { message: "Not found" });
      }
      if (req.method !== "GET")
        return json(res, 405, { message: "Method not allowed" });
      // Static files come only from the web directory, by a strict relative name.
      // Extensionless paths are app routes and load the page shell.
      const file = path === "/" || !extname(path) ? "index.html" : path.slice(1);
      const type = staticTypes[extname(file)];
      let cached = type && /^[\w-]+(\/[\w-]+)*\.\w+$/.test(file) ? staticFile(file) : undefined;
      if (!cached) return json(res, 404, { message: "Not found" });
      // The page names its stylesheet by content, so a browser that kept an old stylesheet cannot pair it with newer
      // scripts: a changed stylesheet is a new address. iOS home-screen apps were seen doing exactly that.
      const sheet = file === "index.html" ? staticFile("style.css") : undefined;
      if (sheet) {
        const body = Buffer.from(cached.body.toString().replace('href="/style.css"', `href="/style.css?v=${sheet.etag.slice(1, 13)}"`));
        cached = { ...cached, body, etag: `"${createHash("sha256").update(body).digest("base64url")}"` };
      }
      // If-None-Match compares weakly (RFC 9110), so a proxy that weakens the tag still gets a 304.
      const fresh = (req.headers["if-none-match"] ?? "").split(",").some((tag) => tag.trim().replace(/^W\//, "") === cached.etag);
      res.writeHead(fresh ? 304 : 200, {
        "Content-Type": type,
        "Cache-Control": file.startsWith("vendor/") || file.startsWith("fonts/") ? "max-age=86400" : "no-cache",
        ETag: cached.etag,
      });
      res.end(fresh ? undefined : cached.body);
    } catch (error) {
      json(
        res,
        error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 503,
        {
          message:
            error instanceof z.ZodError
              ? error.issues
                  .map((i) => `${i.path.join(".")}: ${i.message}`)
                  .join("; ")
              : error instanceof SyntaxError
                ? "Invalid JSON"
                : "Request could not be completed. Check the factory log.",
        },
      );
    }
  });
  server.requestTimeout = 0; // event streams stay open; headersTimeout still bounds slow clients
  server.on("close", () => stopWatching?.());
  server.headersTimeout = 15_000;
  server.maxConnections = 100;
  return server;
}

const staticTypes: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

export function webSettings(env = process.env) {
  const config = webConfigSchema.parse({
    host: env.FACTORY_WEB_HOST,
    port: env.FACTORY_WEB_PORT ? Number(env.FACTORY_WEB_PORT) : undefined,
    publicOrigin: env.FACTORY_PUBLIC_ORIGIN,
  });
  const mode = z.enum(["oidc", "pairing"]).parse(env.FACTORY_AUTH_MODE);
  const oidc =
    mode === "oidc"
      ? oidcSchema.parse({
          issuer: env.OIDC_ISSUER,
          clientId: env.OIDC_CLIENT_ID,
          clientSecret: env.OIDC_CLIENT_SECRET,
          requiredGroup: env.OIDC_REQUIRED_GROUP,
          sessionHours: env.OIDC_SESSION_HOURS,
          recheckSeconds: env.OIDC_RECHECK_SECONDS,
        })
      : undefined;
  if (oidc && !config.publicOrigin.startsWith("https:"))
    throw new Error("SSO requires HTTPS");
  const secret = env.FACTORY_WEB_SESSION_SECRET ?? "";
  if (!oidc && secret.length < 32)
    throw new Error(
      "Set FACTORY_WEB_SESSION_SECRET to at least 32 random characters",
    );
  // Remote MCP clients send a bearer token, so /mcp is served only over HTTPS or on loopback.
  const origin = new URL(config.publicOrigin);
  const mcp = origin.protocol === "https:" ||
    (config.host.startsWith("127.") && /^(?:127\.|localhost$|\[::1\]$)/.test(origin.hostname));
  return { config, secret, oidc, mcp };
}
