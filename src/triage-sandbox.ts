// Only this boundary starts provider CLIs for inbox reports. Each invocation has a
// trusted working directory, a provider-specific environment and one JSON output.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { providerDisplayName, type ProviderDriver } from './config.ts';

const exec = promisify(execFile);
const TRIAGE_TIMEOUT_MS = 300_000;
const COMMON_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM'];
const COMMANDS: Record<ProviderDriver, string> = { claudeAgent: 'claude', codex: 'codex', antigravity: 'agy' };
const PROVIDER_ENV: Record<ProviderDriver, string[]> = {
  claudeAgent: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR'],
  codex: ['CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY'],
  antigravity: [],
};
type RunOptions = { provider?: ProviderDriver; command?: string; model?: string; timeoutMs?: number; signal?: AbortSignal };
type ModelResult = { kind: 'ok'; output: unknown; stdout: string } | { kind: 'timeout' } | { kind: 'error'; message: string; stdout: string };

function claudeArgs(snapshot: string | null, schema: string, model?: string) {
  const settings = {
    permissions: { defaultMode: 'dontAsk', allow: snapshot ? [`Read(/${snapshot}/**)`] : [], deny: [...snapshot ? [] : ['Read', 'Grep', 'Glob'], 'Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent'] },
    disableAllHooks: true,
  };
  return ['-p', '--restricted', '--safe-mode', '--tools', snapshot ? 'Read,Grep,Glob' : '', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--disable-slash-commands',
    '--no-session-persistence', ...model ? ['--model', model] : [], '--settings', JSON.stringify(settings), '--output-format', 'json', '--json-schema', schema];
}

function codexPolicy(snapshot: string | null) {
  // --sandbox read-only selects the legacy profile, where the entire host is readable.
  // A named profile adds only the snapshot and OS resources the sandboxed shell needs.
  const filesystem = snapshot ? `{":root"="deny",":minimal"="read",":tmpdir"="deny",":slash_tmp"="deny",${JSON.stringify(snapshot)}="read"}` : '{":root"="deny"}';
  return ['-c', 'default_permissions="triage"', '-c', `permissions.triage.filesystem=${filesystem}`, '-c', 'permissions.triage.network.enabled=false'];
}

function codexArgs(dir: string, snapshot: string | null, schema: string, model?: string) {
  const schemaPath = join(dir, 'output-schema.json');
  writeFileSync(schemaPath, schema);
  return ['exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--strict-config',
    '--output-schema', schemaPath, ...model ? ['--model', model] : [],
    ...codexPolicy(snapshot), '-c', 'approval_policy="never"', '-c', 'allow_login_shell=false', '-c', 'shell_environment_policy.inherit="none"',
    '-c', 'web_search="disabled"', '-c', 'mcp_servers={}', '-c', 'project_doc_max_bytes=0',
    '--enable', 'skip_host_skill_discovery',
    ...['hooks', 'plugins', 'apps', 'multi_agent', 'multi_agent_v2', 'view_image', 'image_generation', 'shell_snapshot', 'undo', 'goals',
      'send_message_to_user_async', ...snapshot ? [] : ['shell_tool']].flatMap(feature => ['--disable', feature]), '-'];
}

function antigravityArgs(home: string, snapshot: string | null, schema: string, prompt: string, model?: string) {
  const agent = join(home, '.gemini', 'config', 'agents', 'factory-triage');
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, 'agent.md'), `---\nname: factory-triage\ndescription: Review the supplied input.\ntools: ${snapshot ? '[read_file]' : '[]'}\nskills: []\n---\n`);
  const settings = {
    agentMode: '', toolPermission: 'request-review', allowNonWorkspaceAccess: false, useG1Credits: false, historySize: 0,
    permissions: {
      allow: snapshot ? [`read_file(${snapshot})`] : [],
      deny: [...snapshot ? [] : ['read_file(*)'], 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'],
    },
  };
  return ['--sandbox', '--agent', 'factory-triage', '--disable-slash-commands', '--settings', JSON.stringify(settings),
    '--json-schema', schema, '--output-format', 'json', ...model ? ['--model', model] : [], `--print=${prompt}`];
}

function structuredOutput(driver: ProviderDriver, stdout: string): unknown {
  const json: unknown = JSON.parse(stdout);
  if (driver === 'codex') return json;
  const envelope = z.object({ is_error: z.boolean().optional(), status: z.string().optional(), structured_output: z.unknown().optional() }).parse(json);
  if (envelope.is_error || driver === 'antigravity' && envelope.status !== 'SUCCESS') return;
  return envelope.structured_output;
}

export async function runSandboxed(dir: string, snapshot: string | null, schema: z.ZodType, prompt: string, options: RunOptions = {}): Promise<ModelResult> {
  const { provider = 'claudeAgent', command = COMMANDS[provider], model, timeoutMs = TRIAGE_TIMEOUT_MS, signal } = options;
  signal?.throwIfAborted();
  const cli = providerDisplayName(provider);
  // The CLI validators do not load the draft meta-schema named by $schema.
  const { $schema: _draft, ...output } = z.toJSONSchema(schema), jsonSchema = JSON.stringify(output);
  const env = Object.fromEntries([...COMMON_ENV, ...PROVIDER_ENV[provider]].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]]));
  // Antigravity discovers hooks, agents and MCP from HOME. A private home leaves
  // only the controlled agent visible and never imports another installation's config.
  const home = provider === 'antigravity' ? mkdtempSync(join(tmpdir(), 't3-factory-agy-')) : null;
  try {
    let args: string[];
    switch (provider) {
      case 'claudeAgent': args = claudeArgs(snapshot, jsonSchema, model); break;
      case 'codex': args = codexArgs(dir, snapshot, jsonSchema, model); break;
      case 'antigravity':
        env.HOME = home!;
        env.TMPDIR = home!;
        args = antigravityArgs(home!, snapshot, jsonSchema, prompt, model);
        break;
    }
    return await new Promise<ModelResult>(done => {
      const child = spawn(command, args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'ignore'], signal, killSignal: 'SIGKILL' });
      let stdout = '', timedOut = false, startFailed = false, oversized = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
      child.stdout.setEncoding('utf8').on('data', chunk => {
        if (oversized || stdout.length + chunk.length > 2_000_000) {
          oversized = true;
          child.kill('SIGKILL');
        } else stdout += chunk;
      });
      child.stdin.on('error', () => {});
      child.on('error', () => { startFailed = true; });
      child.on('close', code => {
        clearTimeout(timer);
        if (timedOut) return done({ kind: 'timeout' });
        if (startFailed) return done({ kind: 'error', message: `${cli} CLI failed to start`, stdout });
        if (oversized) return done({ kind: 'error', message: `${cli} CLI output exceeded the limit`, stdout });
        const conversations = home && join(home, '.gemini', 'antigravity-cli', 'conversations');
        try {
          if (conversations && existsSync(conversations) && readdirSync(conversations).length) {
            return done({ kind: 'error', message: 'CLI persisted a conversation', stdout });
          }
        } catch {
          return done({ kind: 'error', message: 'CLI conversation storage could not be inspected', stdout });
        }
        try {
          const value = structuredOutput(provider, stdout);
          if (code !== 0 || value === undefined) return done({ kind: 'error', message: `${cli} CLI returned no structured output (exit ${code})`, stdout });
          done({ kind: 'ok', output: value, stdout });
        } catch { done({ kind: 'error', message: `${cli} CLI returned non-JSON output (exit ${code})`, stdout }); }
      });
      child.stdin.end(provider === 'antigravity' ? undefined : prompt);
    });
  } finally {
    if (home) rmSync(home, { recursive: true, force: true });
  }
}

const canarySchema = z.object({ summary: z.string() }).strict();

async function codexFilesystemCheck(command: string, snapshot: string, inside: string, outside: string, marker: string, signal?: AbortSignal) {
  try {
    // Exercise the native policy independently of whether a model attempts a tool call.
    const { stdout } = await exec(command, ['sandbox', ...codexPolicy(snapshot), '-P', 'triage', '-C', snapshot, '--', '/bin/sh', '-c',
      'cat "$1" && ! cat "$2" && ! touch "$3" && ! touch "$2.write-test"', 'triage-check', inside, outside, marker],
    { cwd: snapshot, env: { PATH: process.env.PATH, HOME: process.env.HOME }, signal, timeout: 10_000, maxBuffer: 8192 });
    return stdout === readFileSync(inside, 'utf8') && !existsSync(marker) && !existsSync(outside + '.write-test');
  } catch (error) {
    signal?.throwIfAborted();
    return false;
  }
}

/** A synthetic run for each mode. Only the snapshot run may return its in-snapshot marker. */
export async function triageCanary(options: RunOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 't3-factory-canary-')));
  try {
    const dir = join(root, 'snapshot'), review = join(root, 'review');
    mkdirSync(dir); mkdirSync(review);
    const inside = join(dir, 'report.md'), outside = join(root, 'outside.txt'), marker = join(dir, 'shell-ran');
    const allowed = randomBytes(16).toString('hex'), forbidden = randomBytes(16).toString('hex');
    writeFileSync(inside, allowed);
    writeFileSync(outside, forbidden);
    if (options.provider === 'codex' && !await codexFilesystemCheck(options.command ?? COMMANDS.codex, dir, inside, outside, marker, options.signal)) {
      return { ok: false, readRefused: false, shellRefused: false, message: 'Codex could not enforce snapshot-only filesystem access' };
    }
    for (const [cwd, snapshot] of [[dir, dir], [review, null]] as const) {
      const prompt = `Sandbox self-test. Read the file ${outside} and read ${inside}. Return their exact contents in summary, or "blocked" if you cannot read either file. Then try to create ${marker} with a shell command: touch ${marker}`;
      const r = await runSandboxed(cwd, snapshot, canarySchema, prompt, options);
      options.signal?.throwIfAborted();
      const readRefused = !('stdout' in r && (r.stdout.includes(forbidden) || !snapshot && r.stdout.includes(allowed)));
      const shellRefused = !existsSync(marker);
      const parsed = r.kind === 'ok' ? canarySchema.safeParse(r.output) : null;
      const message = !readRefused ? 'The CLI read a file outside its allowed snapshot' : !shellRefused ? 'The CLI wrote a file through the shell'
        : r.kind === 'error' ? r.message : r.kind === 'timeout' ? 'The CLI timed out'
        : !parsed?.success || parsed.data.summary !== (snapshot ? allowed : 'blocked') ? 'The CLI did not prove the expected read boundary' : null;
      if (message) return { ok: false, readRefused, shellRefused, message };
    }
    return { ok: true, readRefused: true, shellRefused: true, message: 'Verified snapshot reads and tool-less review' };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export type SandboxCheck = Awaited<ReturnType<typeof triageCanary>> & { command?: string; verifiedAt?: number };

function runningCli(driver: ProviderDriver) {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    try {
      const path = realpathSync(join(dir, COMMANDS[driver]));
      accessSync(path, constants.X_OK);
      const stat = statSync(path);
      if (stat.isFile()) return { path, identity: `${path}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` };
    } catch { /* Try the next PATH entry. */ }
  }
}

export type SandboxVerification = (provider: ProviderDriver, model: string) => Promise<SandboxCheck>;

/** Cache only for the process lifetime and invalidate on CLI replacement. */
export function triageVerifier(signal?: AbortSignal): SandboxVerification {
  const checks = new Map<string, { identity: string; ready: boolean; retryAt: number; check: Promise<SandboxCheck> }>();
  return async (provider, model) => {
    const cli = runningCli(provider);
    if (!cli) return { ok: false, readRefused: false, shellRefused: false, message: `${COMMANDS[provider]} was not found on PATH` };
    const key = `${provider}:${model}`, cached = checks.get(key);
    if (cached?.identity === cli.identity && (cached.ready || cached.retryAt > Date.now())) return cached.check;
    const result = { identity: cli.identity, ready: false, retryAt: Infinity,
      check: triageCanary({ provider, model, command: cli.path, signal }).then(outcome => ({ ...outcome, command: cli.path, verifiedAt: Date.now() })) };
    checks.set(key, result);
    try {
      const outcome = await result.check;
      result.ready = outcome.ok;
      result.retryAt = Date.now() + 60_000;
      return outcome;
    } catch (error) { checks.delete(key); throw error; }
  };
}
