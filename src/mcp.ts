// MCP lets agents read and steer the running factory. Every write goes through the scheduler's
// control socket, so agents get the same limits and locks as the CLI and web app. Triage decisions (they are recorded as the owner's) and settings are not exposed.
// `dispatch` takes limit overrides, a model and a provider only from the owner's sessions: it sends this server's working directory,
// and the scheduler refuses them when that is inside an unfinished run's worktree (`refuseRunCaller`), so runs cannot lift limits for work they queue.
// It sends the directory with an Epic too, and the scheduler refuses an Epic (but not its dry run) from inside an unfinished upstream review's worktree,
// so Epics an upstream review files wait for the owner to start them.
import { githubRepoPattern } from '../web/lib/format.js';
import { createInterface } from 'node:readline';
import type { IncomingHttpHeaders } from 'node:http';
import { z } from 'zod';
import { callControl, dispatchOptions, type ControlCommand } from './control.ts';
import { dispatchProviderSchema, overridableLimits, type Config } from './config.ts';
import { readStatus } from './scheduler.ts';
import { Store } from './store.ts';
import type { Permission } from './tokens.ts';

const id = z.string().regex(/^[\w-]{1,64}$/);
type Tool = { permission: Permission; description: string; input: z.ZodObject; command?: (input: any) => ControlCommand; read?: (c: Config) => unknown };
// Status fields an agent needs to pick a run, plan or report; the rest of the status feeds the web page.
const statusFields = ['enabled', 'concurrency', 'work', 'decision', 'upNext', 'plans', 'jobs', 'recent'] as const;
const dispatchDescription = 'Queue factory work now: one ticket (optionally with its dependency chain), an Epic plan, or an upstream review. Omit all targets to let the factory pick the next ticket.';
const agentDispatchInput = z.object({
  ticket: z.string().regex(/^[A-Za-z0-9]{1,32}-\d{1,9}$/).optional(),
  epic: id.optional(),
  upstream: z.string().regex(githubRepoPattern).optional().describe('owner/repo'),
  chain: z.enum(['first', 'all']).optional().describe('With ticket: start its first blocker, or run the whole chain'),
  dryRun: z.boolean().optional(),
}).strict();

export const tools: Record<string, Tool> = {
  factory_status: {
    permission: 'read',
    description: 'Factory state: whether dispatch is enabled, concurrency, the current decision, up next, Epic plans, and runs (jobs) and recent runs.',
    input: z.object({}).strict(),
    read: c => {
      const store = new Store(c.stateDir);
      try { return readStatus(c, store, statusFields); } finally { store.close(); }
    },
  },
  get_ticket: {
    permission: 'read',
    description: 'Read a ticket in a configured project as the factory sees it, including readiness and its runs. Inbox reports are not readable here.',
    input: z.object({ key: z.string().regex(/^[A-Za-z0-9]{1,32}-\d{1,9}$/) }).strict(),
    command: ({ key }) => ({ type: 'ticket', key: key.toUpperCase(), agent: true }),
  },
  dispatch: {
    permission: 'dispatch',
    description: dispatchDescription + ' Without overrideLimits, model or provider, normal limits apply, including the quota reserve and idle time, and the model is chosen automatically from presets marked automatic. overrideLimits, model and provider start it as the owner would from the CLI. They are refused inside a factory run worktree. An upstream review cannot queue an Epic (dryRun is allowed); it reports the Epic for the owner to start.',
    input: agentDispatchInput.extend({
      overrideLimits: z.union([z.literal(true), z.array(z.enum(overridableLimits)).min(1)]).optional().describe('true for every limit, or the limits to lift for this dispatch and its chain or plan. Not available to factory runs'),
      model: z.string().max(64).optional().describe('auto or a model preset ID. Not available to factory runs'),
      provider: dispatchProviderSchema.optional().describe('With automatic model selection: the provider to use. Not available to factory runs'),
    }),
    command: input => {
      const owner = input.overrideLimits !== undefined || input.model !== undefined || input.provider !== undefined;
      const limits = input.overrideLimits === true ? ['--override-limits'] : input.overrideLimits ? ['--override', input.overrideLimits.join(',')] : [];
      return { type: 'dispatch', ...owner || input.epic ? { callerCwd: process.cwd() } : {}, options: dispatchOptions([...owner ? [] : ['--agent'],
        ...input.ticket ? ['--ticket', input.ticket.toUpperCase()] : [], ...input.epic ? ['--epic', input.epic] : [],
        ...input.upstream ? ['--upstream', input.upstream] : [], ...input.chain ? ['--chain', input.chain] : [], ...limits,
        ...input.model ? ['--model', input.model] : [], ...input.provider ? ['--provider', input.provider] : [],
        ...input.dryRun ? ['--dry-run'] : [],
      ]) };
    },
  },
  stop_run: {
    permission: 'stop',
    description: 'Stop a running factory run by its job ID.',
    input: z.object({ jobId: id }).strict(),
    command: ({ jobId }) => ({ type: 'job-stop', jobId }),
  },
  dismiss_run: {
    permission: 'dismiss',
    description: 'Dismiss a run whose T3 thread was deleted. resetTicket returns its ticket to the ready queue.',
    input: z.object({ jobId: id, resetTicket: z.boolean().default(false) }).strict(),
    command: ({ jobId, resetTicket }) => ({ type: 'job-dismiss', jobId, resetTicket }),
  },
  cancel_plan: {
    permission: 'plans',
    description: 'Cancel an active Epic plan. Runs already started continue.',
    input: z.object({ planId: id }).strict(),
    command: ({ planId }) => ({ type: 'plan-cancel', planId }),
  },
  dismiss_plan_ticket: {
    permission: 'plans',
    description: 'Dismiss a ticket from an active chain or Epic plan so the plan skips it and stops waiting on it. The tracker ticket is unchanged.',
    input: z.object({ planId: id, taskId: id }).strict(),
    command: ({ planId, taskId }) => ({ type: 'plan-dismiss', planId, taskId }),
  },
  order_plans: {
    permission: 'plans',
    description: 'Set the order active Epic plans are worked in.',
    input: z.object({ planIds: z.array(id).min(1).max(200) }).strict(),
    command: ({ planIds }) => ({ type: 'plan-order', planIds }),
  },
};

// An HTTP request cannot prove the caller's worktree. Share the command without the server's working directory, and admit only agent dispatch arguments.
const httpDispatch = (input: z.infer<typeof agentDispatchInput>): ControlCommand => {
  const { callerCwd: _, ...command } = tools.dispatch.command!(input) as Extract<ControlCommand, { type: 'dispatch' }>;
  return command;
};
const httpTools = { ...tools, dispatch: { ...tools.dispatch, input: agentDispatchInput, command: httpDispatch, description: dispatchDescription + ' Normal scheduler limits apply. Factory selects an automatic model and reports why work did not start.' } };
const legacyVersions = ['2025-11-25', '2025-06-18'];
const modernVersion = '2026-07-28';
const supportedVersions = [modernVersion, ...legacyVersions];
const capabilities = { tools: {} };
const serverInfo = { name: 't3-factory', version: '0.1.0' };
type RpcId = string | number;
type McpMessage = { id?: RpcId; method?: string; params?: Record<string, unknown> };
const rpcError = (id: RpcId | null | undefined, code: number, message: string, data?: object) => ({
  jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data && { data }) },
});
const text = (value: unknown, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], ...isError ? { isError } : {} });

async function callTool(stateDir: string, tool: Tool, args: unknown, config: () => Config) {
  try {
    const input = tool.input.parse(args ?? {});
    if (tool.read) return text(tool.read(config()));
    const result = await callControl(stateDir, tool.command!(input));
    if (!result) return text({ message: 'The factory scheduler is not running' }, true);
    return text(result.data, result.code !== 0);
  } catch (error) {
    return text({ message: error instanceof z.ZodError ? z.prettifyError(error) : String(error instanceof Error ? error.message : error) }, true);
  }
}

// One JSON-RPC message in, its response out (undefined for notifications).
// `granted` limits an HTTP token to its permissions; the local stdio server has them all.
export async function handleMcp(stateDir: string, message: McpMessage, config: () => Config, transport: 'stdio' | 'http' | 'http-modern' = 'stdio', granted?: readonly Permission[]) {
  const available: Record<string, Tool> = transport === 'stdio' ? tools : httpTools;
  const modern = transport === 'http-modern';
  const cacheHints = modern ? { ttlMs: 0, cacheScope: 'private' } : {};
  const reply = (result: object) => ({ jsonrpc: '2.0', id: message.id, result: modern ? { resultType: 'complete', ...result } : result });
  if (message.id === undefined) return undefined;
  if (message.method === 'initialize' && !modern) {
    const requested = typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '';
    const protocolVersion = transport === 'stdio' ? requested || '2025-06-18' : legacyVersions.includes(requested) ? requested : legacyVersions[0];
    return reply({ protocolVersion, capabilities, serverInfo });
  }
  if (message.method === 'server/discover' && modern)
    return reply({ supportedVersions, capabilities, _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo }, ...cacheHints });
  if (message.method === 'ping') return reply({});
  if (message.method === 'tools/list') {
    const catalog = Object.entries(available).map(([name, tool]) => ({
      name, description: tool.description, inputSchema: z.toJSONSchema(tool.input, { io: 'input' }),
    }));
    return reply({ tools: catalog, ...cacheHints });
  }
  if (message.method === 'tools/call') {
    const name = message.params?.name;
    if (typeof name === 'string' && Object.hasOwn(available, name)) {
      const { permission } = available[name];
      if (granted && !granted.includes(permission)) return reply(text({ message: `This token lacks the ${permission} permission needed for ${name}` }, true));
      return reply(await callTool(stateDir, available[name], message.params?.arguments, config));
    }
    const error = `Unknown tool: ${name}`;
    return modern ? rpcError(message.id, -32602, error) : reply(text({ message: error }, true));
  }
  return rpcError(message.id, -32601, `Method not found: ${message.method}`);
}

const httpMessage = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number().int()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

// Streamable HTTP allows one JSON response per POST. Factory tools have no server-initiated messages or sessions.
export async function handleHttpMcp(stateDir: string, headers: IncomingHttpHeaders, body: string, config: () => Config, granted: readonly Permission[]) {
  let payload: unknown;
  try { payload = JSON.parse(body); }
  catch { return { status: 400, body: rpcError(null, -32700, 'Parse error') }; }
  const parsed = httpMessage.safeParse(payload);
  if (!parsed.success) return { status: 400, body: rpcError(null, -32600, 'Invalid Request') };
  const message = parsed.data;
  const version = headers['mcp-protocol-version'];
  const meta = message.params?._meta as Record<string, unknown> | undefined;
  const bodyVersion = meta?.['io.modelcontextprotocol/protocolVersion'];
  if (version !== undefined && (typeof version !== 'string' || !supportedVersions.includes(version)))
    return { status: 400, body: rpcError(message.id, -32022, 'Unsupported protocol version', { supported: supportedVersions, requested: version }) };
  const modern = version === modernVersion;
  if (modern || bodyVersion !== undefined) {
    const name = headers['mcp-name'];
    const encoded = typeof name === 'string' && /^=\?base64\?([A-Za-z0-9+/]+={0,2})\?=$/.exec(name);
    const toolName = encoded ? Buffer.from(encoded[1], 'base64').toString('utf8') : name;
    if (!modern || bodyVersion !== version || headers['mcp-method'] !== message.method ||
        (message.method === 'tools/call' && (typeof toolName !== 'string' || toolName !== message.params?.name)))
      return { status: 400, body: rpcError(message.id, -32020, 'MCP request headers must match the message') };
  }
  const response = await handleMcp(stateDir, message, config, modern ? 'http-modern' : 'http', granted);
  if (!response) return { status: 202 };
  return { status: modern && 'error' in response && response.error.code === -32601 ? 404 : 200, body: response };
}

export function serveMcp(stateDir: string, config: () => Config) {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', async line => {
    if (!line.trim()) return;
    let response;
    try { response = await handleMcp(stateDir, JSON.parse(line), config); }
    catch { response = rpcError(null, -32700, 'Parse error'); }
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  });
}
