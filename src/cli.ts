import fs from 'node:fs';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { spawn } from 'node:child_process';
import { createRun, KEYS, listRuns, loadRun, runDir, workspaceDir, type SkillRef } from './store.ts';
import { discoverSkills, installSkills, resolveSkill, sameSkills } from './skills.ts';
import { runVariant } from './runner.ts';
import { describeSettings, editSettings, loadSettings, positive, type Settings } from './settings.ts';
import { pickSkills } from './picker.ts';
import { ask } from './terminal.ts';
import { createProgress, paint } from './progress.ts';
import { ensureServer, stopServer } from './background.ts';

const HELP = `tastetest: A/B test Claude Code skills

Usage
  tastetest                                    build two sites, asking for the prompt and skills
  tastetest <prompt> --a <skill> --b <skill>   the same without being asked
  tastetest view [run-id]                      open the results (newest run by default)
  tastetest stop                               stop the results site
  tastetest list                               list past runs
  tastetest settings                           set the model, effort, budget and timeout
  tastetest skills                             list skills you can test by name

A skill is a name from "tastetest skills" or a path to a folder with a SKILL.md.
Repeat --a/--b, or separate with commas, to test several together. Leave one
side out to compare against no skills. Leave both out to pick from a list.

Options (model, effort, budget and timeout override your saved settings)
  -a, --a <skill>        skill for side A
  -b, --b <skill>        skill for side B
  -f, --file <path>      read the prompt from a file
  -m, --model <model>    model for both sides, or "default"
      --effort <level>   effort for both sides (low, medium, high, xhigh, max),
                         or "default"
      --budget <usd>     spending cap per side, or "none"
      --timeout <min>    time limit per side, or "none" (default 30)
      --allow-bash       let Claude run shell commands, unsandboxed, for skills with scripts
      --force-skills     tell each side to open its skills before it starts
      --no-blind         show which side is which from the start
  -h, --help             show this help
  -v, --version          show the version

Options for view
      --port <port>      port for the results site (default 4321)
      --no-open          don't open the browser

Example
  tastetest "a landing page for a neighbourhood bakery" --a frontend-design
`;

const OPTIONS = {
  a: { type: 'string', short: 'a', multiple: true, default: [] },
  b: { type: 'string', short: 'b', multiple: true, default: [] },
  file: { type: 'string', short: 'f' },
  model: { type: 'string', short: 'm' },
  effort: { type: 'string' },
  budget: { type: 'string' },
  timeout: { type: 'string' },
  'allow-bash': { type: 'boolean', default: false },
  'force-skills': { type: 'boolean', default: false },
  'no-blind': { type: 'boolean', default: false },
  port: { type: 'string', default: '4321' },
  'no-open': { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const satisfies ParseArgsConfig['options'];

const parse = (args: string[]) => parseArgs({ args, options: OPTIONS, allowPositionals: true });
type Options = ReturnType<typeof parse>['values'];

// A flag beats the saved setting; "default" or "none" clears it for one run.
function withSaved(opts: Options): Settings {
  const saved = loadSettings();
  const number = (key: 'budget' | 'timeout') => {
    const flag = opts[key];
    return flag === undefined ? saved[key] : flag === 'none' ? null : positive(flag, `--${key}`);
  };
  const name = (key: 'model' | 'effort') => {
    const flag = opts[key];
    return flag === undefined ? saved[key] : flag === 'default' ? null : flag;
  };
  return { model: name('model'), effort: name('effort'), budget: number('budget'), timeout: number('timeout') };
}

function parsePort(value: string): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || n > 65535) throw new Error(`--port must be between 0 and 65535, got "${value}"`);
  return n;
}

export async function main(argv: string[]): Promise<void> {
  const { values: opts, positionals } = parse(argv);
  if (opts.version) {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return console.log(pkg.version);
  }
  if (opts.help || (!argv.length && !process.stdin.isTTY)) return console.log(HELP);

  const [command, ...rest] = positionals;
  if (!opts.file) {
    if (command === 'list' && !rest.length) return printRuns();
    if (command === 'settings' && !rest.length) return editSettings();
    if (command === 'stop' && !rest.length) return stop();
    if (command === 'skills' && !rest.length) return printSkills();
    if (command === 'view' && rest.length < 2) {
      if (rest[0]) loadRun(rest[0]);
      return serve(rest[0], opts);
    }
  }
  return compare(positionals, opts);
}

async function compare(positionals: string[], opts: Options): Promise<void> {
  if (opts.file && positionals.length) throw new Error('Give the prompt as text or with --file, not both');
  if (positionals.length > 1) throw new Error('Put the prompt in quotes so it arrives as one argument');
  const resolveSet = (specs: string[]) =>
    specs.flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean).map((s) => resolveSkill(s));
  // With neither side given, ask. With one, the other has no skills.
  const askSkills = !opts.a.length && !opts.b.length && process.stdin.isTTY && process.stdout.isTTY;
  const given = { a: resolveSet(opts.a), b: resolveSet(opts.b) };
  if (!askSkills && sameSkills(given.a, given.b)) {
    throw new Error('Both sides have the same skills. Use --a and --b to make them differ');
  }
  const settings = withSaved(opts);
  const runOpts = {
    model: settings.model,
    effort: settings.effort,
    allowBash: opts['allow-bash'],
    forceSkills: opts['force-skills'],
    maxBudgetUsd: settings.budget,
    timeoutMs: settings.timeout && settings.timeout * 60_000,
  };

  // Asked last, so a mistyped skill or option fails before the user writes a prompt.
  const prompt = (opts.file ? fs.readFileSync(opts.file, 'utf8') : positionals[0] ?? await ask('Prompt: '))?.trim();
  if (prompt === undefined) throw new Error('No prompt given');
  if (!prompt) throw new Error('The prompt is empty');

  const { a: skillsA, b: skillsB } = askSkills ? await pickSkills() : given;

  const run = createRun({ prompt, skillsA, skillsB, blind: !opts['no-blind'] });
  try {
    installSkills(skillsA, workspaceDir(run.id, 'a'));
    installSkills(skillsB, workspaceDir(run.id, 'b'));
  } catch (err) {
    fs.rmSync(runDir(run.id), { recursive: true, force: true });
    throw err;
  }

  const names = (skills: SkillRef[]) => skills.map((s) => s.name).join(', ') || 'no skills';
  console.log(`Run ${run.id}\n${paint('a', `A: ${names(skillsA)}`)}\n${paint('b', `B: ${names(skillsB)}`)}\n${describeSettings(settings).join(' | ')}\n`);

  const abort = new AbortController();
  const progress = createProgress();
  const onInterrupt = () => {
    progress.log('Stopping both sides...');
    abort.abort();
  };
  process.once('SIGINT', onInterrupt);
  await Promise.all(KEYS.map(async (key) => {
    await runVariant(run, key, { ...runOpts, ...progress, signal: abort.signal });
    progress.finish(run.variants[key]);
  }));
  process.removeListener('SIGINT', onInterrupt);
  progress.stop();

  const sides = Object.values(run.variants);
  for (const v of sides) if (v.error) console.log(paint(v.key, `\n${v.key.toUpperCase()} failed: ${v.error}`));
  if (runOpts.forceSkills) {
    for (const v of sides.filter((s) => s.status === 'done')) {
      const unused = v.skills.map((s) => s.name).filter((name) => !v.usedSkills.includes(name));
      if (unused.length) console.log(paint(v.key, `\n${v.key.toUpperCase()} was told to use ${unused.join(', ')} but never opened it`));
    }
  }
  if (abort.signal.aborted) {
    process.exitCode = 130;
    return;
  }
  if (sides.every((v) => v.status === 'failed')) throw new Error('Both sides failed, so there is nothing to compare');
  console.log(`\nCompare them with: tastetest view ${run.id}`);
}

async function serve(id: string | undefined, opts: Options): Promise<void> {
  const port = parsePort(opts.port);
  const server = await ensureServer(port);
  const url = id ? new URL(`/runs/${id}`, server.url).href : server.url;
  console.log(`\nResults: ${url}\nRunning in the background. Stop it with: tastetest stop`);
  if (!opts['no-open']) openBrowser(url);
}

async function stop(): Promise<void> {
  console.log((await stopServer()) ? 'Stopped the results site.' : 'The results site is not running.');
}

function openBrowser(url: string): void {
  const [cmd, args]: [string, string[]] =
    process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  // The URL is already printed, so a missing opener is not an error.
  spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

function printRuns(): void {
  const runs = listRuns();
  if (!runs.length) return console.log('No runs yet. Start one with: tastetest "<prompt>" --a <skill>');
  for (const run of runs) {
    const prompt = run.prompt.replace(/\s+/g, ' ');
    const winner = !run.vote ? 'no vote' : run.vote === 'tie' ? 'tie'
      : `won by ${run.variants[run.vote].skills.map((s) => s.name).join(', ') || 'no skills'}`;
    console.log(`${run.id}  ${prompt.length > 50 ? `${prompt.slice(0, 49)}…` : prompt}  (${winner})`);
  }
}

function printSkills(): void {
  const skills = discoverSkills();
  if (!skills.length) return console.log('No installed skills found. You can still pass a path to a skill folder.');
  const width = Math.max(...skills.map((s) => s.name.length));
  for (const s of skills) console.log(`${s.name.padEnd(width)}  ${s.origin}`);
}
