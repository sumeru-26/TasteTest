import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { RunListener, Thinking, Usage } from './progress.ts';
import { isErrno, messageOf, saveRun, transcriptPath, workspaceDir, type Key, type Run, type Variant } from './store.ts';
import { folderName } from './skills.ts';

export interface ClaudeFlags {
  model?: string | null;
  effort?: string | null;
  allowBash?: boolean;
  /** null = no cap. */
  maxBudgetUsd?: number | null;
  showThinking?: boolean;
}

export interface RunOptions extends ClaudeFlags, Partial<RunListener> {
  /** null = no limit. */
  timeoutMs?: number | null;
  signal?: AbortSignal;
  forceSkills?: boolean;
}

// The parts of Claude Code's stream-json output used here. Its shape is not under our control,
// so every field is optional.
interface ToolInput {
  file_path?: string;
  skill?: string;
}
interface ContentBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: ToolInput;
  tool_use_id?: string;
  is_error?: boolean;
}
interface TokenUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
}
interface StreamEvent {
  type?: string;
  message?: { usage?: TokenUsage };
  content_block?: ContentBlock;
  delta?: { text?: string; partial_json?: string; thinking?: string; estimated_tokens?: number | null };
  usage?: TokenUsage;
}
interface StreamMessage {
  type?: string;
  subtype?: string;
  event?: StreamEvent;
  message?: { content?: ContentBlock[] | string };
  model?: string;
  skills?: string[];
  is_error?: boolean;
  result?: string;
  errors?: string[];
  total_cost_usd?: number;
  duration_ms?: number;
  num_turns?: number;
  usage?: TokenUsage;
}

const TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Skill'];

const forceLine = (names: string[]) => `
Before anything else, open ${names.length > 1 ? 'each of these skills' : 'this skill'} with the Skill tool, then follow ${names.length > 1 ? 'them' : 'it'} while building: ${names.join(', ')}`;

const wrapPrompt = (prompt: string, forced: string[] = []) => `Build the website described below as a static site in the current directory.
Put index.html at the root. It must work when opened directly in a browser, with no build step.
Nobody is available to answer questions, so make reasonable choices and finish the site.${forced.length ? forceLine(forced) : ''}

${prompt}`;

export function buildArgs({ model, effort, allowBash = false, maxBudgetUsd, showThinking = true }: ClaudeFlags = {}): string[] {
  // Only Skill is pre-approved: allowing Read outright would open the other side's workspace.
  return [
    '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence',
    '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
    '--tools', [...TOOLS, ...(allowBash ? ['Bash'] : [])].join(','),
    '--allowedTools', allowBash ? 'Skill,Bash' : 'Skill',
    // Not listed in --help. Without it, thinking arrives as empty text.
    ...(showThinking ? ['--thinking-display', 'summarized'] : []),
    ...(model ? [`--model=${model}`] : []),
    ...(effort ? [`--effort=${effort}`] : []),
    ...(maxBudgetUsd ? [`--max-budget-usd=${maxBudgetUsd}`] : []),
  ];
}

const SESSION_VAR = /^(CLAUDECODE|AI_AGENT|CLAUDE_(EFFORT|PID|AGENT_SDK_\w+)|CLAUDE_CODE_\w+|MCP_CONNECTION_NONBLOCKING)$/i;
const KEEP_VAR = /^CLAUDE_CODE_(OAUTH_(TOKEN|REFRESH_TOKEN|SCOPES)|USE_\w+|SKIP_\w+_AUTH|API_\w+|CLIENT_\w+|CERT_STORE|PROXY_\w+|GIT_BASH_PATH|MAX_OUTPUT_TOKENS|DISABLE_\w+)$/i;

export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const kept = Object.entries(env).filter(([name]) => !SESSION_VAR.test(name) || KEEP_VAR.test(name));
  return {
    ...Object.fromEntries(kept),
    // Claude Code reads CLAUDE.md from every parent folder, even past a git root.
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
    // Git status would mention .claude/ on the side that has skills.
    CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
  };
}

// Skills, commands and agents are looked up through parent folders until a git root.
function markAsRoot(workspace: string): void {
  const git = path.join(workspace, '.git');
  for (const dir of ['objects', 'refs']) fs.mkdirSync(path.join(git, dir), { recursive: true });
  fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n');
}

const NOT_FOUND = 'Claude Code not found. Install it and make sure "claude" is on your PATH, or set TASTETEST_CLAUDE to its location';

// npm's .cmd shims need a shell to run, so find the program they point to instead.
function shimTarget(shim: string): string {
  const targets = [...fs.readFileSync(shim, 'utf8').matchAll(/%~?dp0%?\\([^"%]+\.(?:[cm]?js|exe))"/gi)]
    .map((m) => m[1]).filter((t) => !/(^|\\)node\.exe$/i.test(t));
  if (!targets.length) throw new Error(`Can't tell what ${shim} runs. Set TASTETEST_CLAUDE to claude.exe or its cli.js`);
  return path.resolve(path.dirname(shim), targets.at(-1)!);
}

function findClaude(): { command: string; prefix: string[] } {
  let file = process.env.TASTETEST_CLAUDE;
  if (!file) {
    const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
    file = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
      .flatMap((dir) => names.map((name) => path.join(dir.replace(/^"|"$/g, ''), name)))
      .find((f) => {
        try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; }
      });
  }
  if (!file || !fs.existsSync(file)) throw new Error(NOT_FOUND);
  file = path.resolve(file);
  if (/\.(cmd|bat)$/i.test(file)) file = shimTarget(file);
  return /\.[cm]?js$/i.test(file) ? { command: process.execPath, prefix: [file] } : { command: file, prefix: [] };
}

function killTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      .on('error', () => child.kill());
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

export function findEntry(workspace: string): string | null {
  const pages: string[] = [];
  let level = [''];
  while (level.length) {
    const next: string[] = [];
    for (const dir of level) {
      const entries = fs.readdirSync(path.join(workspace, dir), { withFileTypes: true })
        .sort((x, y) => (x.name < y.name ? -1 : 1));
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) next.push(rel);
        else if (e.isFile() && /\.html$/i.test(e.name)) pages.push(rel);
      }
    }
    level = next;
  }
  return pages.find((p) => /(^|\/)index\.html$/i.test(p)) ?? pages[0] ?? null;
}

function describe({ name, input = {} }: Pick<ContentBlock, 'name' | 'input'>, workspace: string): string {
  const file = () => {
    const target = input.file_path ?? '';
    const rel = path.relative(workspace, path.resolve(workspace, target));
    return rel.startsWith('..') || path.isAbsolute(rel) ? path.basename(target) : rel.replaceAll('\\', '/');
  };
  switch (name) {
    case 'Write': return `Writing ${file()}`;
    case 'Edit': return `Editing ${file()}`;
    case 'Read': return `Reading ${file()}`;
    case 'Glob': case 'Grep': return 'Searching files';
    case 'Skill': return `Using skill ${input.skill}`;
    case 'Bash': return 'Running a command';
    default: return `Using ${name}`;
  }
}

function resultError(result: StreamMessage): string | null {
  if (result.subtype === 'error_max_budget_usd') return 'Claude hit the spending cap before finishing';
  if (!result.is_error && result.subtype === 'success') return null;
  const detail = result.result || result.errors?.join('; ') || result.subtype;
  return `Claude Code reported an error: ${detail}`;
}

/** Follows partial messages to report tokens so far. Counts are exact once a message ends, estimated before that. */
function createMeter(workspace: string, { onUsage, onThinking }: {
  onUsage: (usage: Usage) => void;
  onThinking: (thinking: Thinking) => void;
}): (event: StreamEvent) => void {
  let output = 0; // finished messages
  let input = 0;
  let thinking = 0; // current message
  let chars = 0;
  let status = 'Starting';
  let block: { type?: string; name?: string; json: string; named: boolean } | null = null;
  const report = () => {
    const estimate = Math.round(thinking + chars / 3.5);
    onUsage({ output: output + estimate, input, estimated: estimate > 0, status });
  };
  return (event) => {
    if (event.type === 'message_start') {
      const u = event.message?.usage ?? {};
      input += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    } else if (event.type === 'content_block_start') {
      block = { type: event.content_block?.type, name: event.content_block?.name, json: '', named: false };
      status = block.type === 'thinking' ? 'Thinking' : block.type === 'tool_use' ? describe({ name: block.name }, workspace) : 'Replying';
    } else if (event.type === 'content_block_delta') {
      const d = event.delta ?? {};
      thinking += d.estimated_tokens ?? 0;
      chars += (d.text ?? d.partial_json ?? '').length;
      if (d.thinking) onThinking({ text: d.thinking, done: false });
      if (d.partial_json && block && !block.named) {
        block.json += d.partial_json;
        const field = block.json.match(/"(file_path|skill)"\s*:\s*("(?:[^"\\]|\\.)*")/);
        if (field) {
          block.named = true;
          status = describe({ name: block.name, input: { [field[1]!]: JSON.parse(field[2]!) as string } }, workspace);
        }
      }
    } else if (event.type === 'content_block_stop') {
      if (block?.type === 'thinking') onThinking({ text: '', done: true });
      block = null;
    } else if (event.type === 'message_delta' && event.usage?.output_tokens != null) {
      output += event.usage.output_tokens;
      thinking = chars = 0;
    } else return;
    report();
  };
}

/** Runs one side. Failures end up in the variant's status and error, not as a rejection. */
export async function runVariant(run: Run, key: Key, {
  timeoutMs, signal, forceSkills = false, onEvent = () => {}, onUsage = () => {}, onThinking = () => {}, ...flags
}: RunOptions = {}): Promise<void> {
  const variant = run.variants[key];
  Object.assign(variant, { status: 'running', error: null, usedSkills: [], entry: null });
  saveRun(run);
  try {
    const workspace = workspaceDir(run.id, key);
    markAsRoot(workspace);
    const meter = createMeter(workspace, {
      onUsage: (e) => onUsage({ key, ...e }),
      onThinking: (e) => onThinking({ key, ...e }),
    });
    const start = (extra: ClaudeFlags = {}) => runClaude({
      run, variant, workspace, flags: { ...flags, ...extra }, forceSkills, timeoutMs, signal, meter, emit: (text) => onEvent({ key, text }),
    });
    await start().catch((err: unknown) => {
      // The flag is undocumented, so a future Claude Code may reject it. Build without live thinking then.
      if (!/unknown option.*--thinking-display/i.test(messageOf(err))) throw err;
      return start({ showThinking: false });
    });
    variant.entry = findEntry(workspace);
    if (!variant.entry) throw new Error('Claude finished without creating an HTML page');
    variant.status = 'done';
  } catch (err) {
    variant.status = 'failed';
    variant.error = messageOf(err);
  }
  saveRun(run);
}

interface Session {
  run: Run;
  variant: Variant;
  workspace: string;
  flags: ClaudeFlags;
  forceSkills: boolean;
  timeoutMs?: number | null;
  signal?: AbortSignal;
  meter: (event: StreamEvent) => void;
  emit: (text: string) => void;
}

function runClaude({ run, variant, workspace, flags, forceSkills, timeoutMs, signal, meter, emit }: Session): Promise<void> {
  const { command, prefix } = findClaude();
  if (signal?.aborted) throw new Error('Stopped before it finished');

  const installed = new Map(variant.skills.map((s) => [folderName(s.name), s.name]));
  const pendingSkills = new Map<string, string>();
  let failure: string | null = null;
  let result: StreamMessage | null = null;
  let started = false;

  return new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, ...buildArgs(flags)], {
      cwd: workspace, env: childEnv(), windowsHide: true, detached: process.platform !== 'win32',
    });
    const transcript = fs.createWriteStream(transcriptPath(run.id, variant.key));
    const stop = (reason: string) => { failure ??= reason; killTree(child); };
    const onAbort = () => stop('Stopped before it finished');
    const timer = timeoutMs
      ? setTimeout(() => stop(`Timed out after ${Math.round(timeoutMs / 1000)} seconds`), Math.min(timeoutMs, 2 ** 31 - 1))
      : undefined;
    signal?.addEventListener('abort', onAbort, { once: true });
    transcript.on('error', (err) => stop(`Couldn't write the transcript: ${err.message}`));

    const onMessage = (msg: StreamMessage) => {
      if (msg.type === 'system' && msg.subtype === 'init') {
        started = true;
        variant.model = msg.model ?? null;
        const missing = [...installed].filter(([folder]) => !msg.skills?.includes(folder)).map(([, name]) => name);
        if (missing.length) stop(`Claude Code didn't load ${missing.join(', ')}. Check the SKILL.md frontmatter`);
      } else if (msg.type === 'result') {
        result = msg;
        variant.costUsd = msg.total_cost_usd ?? null;
        variant.durationMs = msg.duration_ms ?? null;
        variant.turns = msg.num_turns ?? null;
        variant.outputTokens = msg.usage?.output_tokens ?? null;
      }
      const content = Array.isArray(msg.message?.content) ? msg.message.content : [];
      for (const block of content) {
        if (block.type === 'tool_use') {
          emit(describe(block, workspace));
          if (block.name === 'Skill' && block.id && block.input?.skill) pendingSkills.set(block.id, block.input.skill);
        } else if (block.type === 'tool_result') {
          const skill = pendingSkills.get(block.tool_use_id ?? '');
          if (!skill) continue;
          const name = installed.get(skill) ?? skill;
          if (!block.is_error && !variant.usedSkills.includes(name)) variant.usedSkills.push(name);
        }
      }
    };

    let buffer = '';
    const onLine = (line: string) => {
      let msg: StreamMessage | null = null;
      try { msg = JSON.parse(line) as StreamMessage; } catch { /* not JSON: keep it in the transcript */ }
      // Partial messages are repeated in full later, so they stay out of the transcript.
      if (msg?.type === 'stream_event') return meter(msg.event ?? {});
      if (line) transcript.write(`${line}\n`);
      if (msg && typeof msg === 'object') onMessage(msg);
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop() ?? '';
      lines.forEach(onLine);
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
    child.stdin.on('error', () => {});
    child.stdin.end(wrapPrompt(run.prompt, forceSkills ? [...installed.keys()] : []));

    let settled = false;
    const settle = (code: number | null, spawnError?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      onLine(buffer);
      const tail = stderr.trim().split('\n').slice(-8).join('\n');
      const withTail = (text: string) => (tail ? `${text}\n${tail}` : text);
      let error = failure;
      if (!error && spawnError) error = isErrno(spawnError, 'ENOENT') ? NOT_FOUND : `Couldn't start Claude Code: ${spawnError.message}`;
      const reported = result && resultError(result);
      if (!error && reported) error = withTail(reported);
      if (!error && (code !== 0 || !result || !started)) {
        error = withTail(code ? `Claude Code exited with code ${code}` : 'Claude Code stopped before finishing');
      }
      const done = () => (error ? reject(new Error(error)) : resolve());
      if (transcript.destroyed) done();
      else transcript.end(done);
    };
    child.on('error', (err) => settle(null, err));
    child.on('close', (code) => settle(code));
    // A background process left behind by Bash can hold the pipes open after Claude exits.
    child.on('exit', (code) => setTimeout(() => {
      if (settled) return;
      if (process.platform !== 'win32') try { process.kill(-child.pid!, 'SIGKILL'); } catch {}
      child.stdout.destroy();
      child.stderr.destroy();
      settle(code);
    }, 3000).unref());
  });
}
