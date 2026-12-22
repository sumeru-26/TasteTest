import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildArgs, childEnv, findEntry, runVariant, type RunOptions } from '../src/runner.ts';
import { createRun, loadRun, transcriptPath, workspaceDir, KEYS, type Key, type Run } from '../src/store.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tastetest-runner-'));
const fake = path.join(root, 'claude.mjs');
fs.writeFileSync(fake, `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const mode = process.env.FAKE_MODE;
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync('seen.json', JSON.stringify({ argv: process.argv.slice(2), stdin, nested: process.env.CLAUDECODE ?? null }));
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const use = (id, name, input) => say({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const answer = (id, is_error) => say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error }] } });
if (mode === 'crash') { console.error('boom: bad config'); process.exit(3); }
const skills = fs.existsSync('.claude/skills') && mode !== 'unloaded' ? fs.readdirSync('.claude/skills') : [];
say({ type: 'system', subtype: 'init', model: 'fake-model', skills });
if (mode === 'hang' || mode === 'unloaded') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
  fs.writeFileSync('pids.json', JSON.stringify([process.pid, child.pid]));
  setInterval(() => {}, 1000);
} else {
  use('1', 'Skill', { skill: 'demo' }); answer('1', false);
  use('2', 'Skill', { skill: 'broken' }); answer('2', true);
  use('3', 'Write', { file_path: process.cwd() + '/index.html' });
  if (mode !== 'empty') fs.writeFileSync('index.html', '<h1>hi</h1>');
  const failed = mode === 'budget' ? { subtype: 'error_max_budget_usd', is_error: true }
    : mode === 'api' ? { subtype: 'success', is_error: true, result: 'Please run /login' }
    : { subtype: 'success', is_error: false, result: 'done é' };
  process.stdout.write(JSON.stringify({ type: 'result', total_cost_usd: 0.5, duration_ms: 1200, num_turns: 3, usage: { output_tokens: 42 }, ...failed }));
}
`);
process.env.TASTETEST_HOME = path.join(root, 'home');
process.env.TASTETEST_CLAUDE = fake;
process.env.CLAUDECODE = '1';
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const DEMO = [{ name: 'plug:demo', source: 'unused' }];
function newRun(prompt = 'a site') {
  const run = createRun({ prompt, skillsA: DEMO, skillsB: [] });
  fs.mkdirSync(path.join(workspaceDir(run.id, 'a'), '.claude', 'skills', 'demo'), { recursive: true });
  return run;
}
async function runFake(mode: string, opts?: RunOptions, run = newRun()) {
  process.env.FAKE_MODE = mode;
  await runVariant(run, 'a', opts);
  assert.deepEqual(loadRun(run.id).variants.a, run.variants.a);
  return run.variants.a;
}
interface Seen {
  argv: string[];
  stdin: string;
  nested: string | null;
}
const seen = (run: Run, key: Key) => JSON.parse(fs.readFileSync(path.join(workspaceDir(run.id, key), 'seen.json'), 'utf8')) as Seen;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function assertKilled(run: Run) {
  const pids = JSON.parse(fs.readFileSync(path.join(workspaceDir(run.id, 'a'), 'pids.json'), 'utf8')) as number[];
  for (let i = 0; i < 50 && pids.some(alive); i++) await sleep(100);
  assert.deepEqual(pids.filter(alive), []);
}

test('records a successful run', async () => {
  const run = newRun();
  const events: { key: Key; text: string }[] = [];
  const v = await runFake('ok', { onEvent: (e) => events.push(e) }, run);
  assert.deepEqual(v, {
    key: 'a', skills: DEMO, status: 'done', error: null, usedSkills: ['plug:demo'], entry: 'index.html',
    model: 'fake-model', costUsd: 0.5, durationMs: 1200, turns: 3, outputTokens: 42,
  });
  assert.deepEqual(events[0], { key: 'a', text: 'Using skill demo' });
  assert.ok(events.some((e) => e.text === 'Writing index.html'));
  const lines = fs.readFileSync(transcriptPath(run.id, 'a'), 'utf8').trimEnd().split('\n');
  assert.equal(JSON.parse(lines.at(-1)!).result, 'done é');
});

test('gives both sides the same prompt and flags, with the prompt only on stdin', async () => {
  const run = newRun('café" & calc.exe %PATH% $(whoami)');
  process.env.FAKE_MODE = 'ok';
  await Promise.all(KEYS.map((key) => runVariant(run, key, { model: 'haiku' })));
  const [a, b] = [seen(run, 'a'), seen(run, 'b')];
  assert.deepEqual(a, b);
  assert.ok(a.stdin.endsWith(run.prompt));
  assert.ok(!a.argv.join(' ').includes('calc.exe'));
  assert.doesNotMatch(a.stdin, /skill|compar|test/i);
  assert.equal(a.nested, null);
});

test('explains failures', async () => {
  assert.match((await runFake('crash')).error!, /code 3\nboom: bad config/);
  assert.match((await runFake('empty')).error!, /without creating an HTML page/);
  assert.match((await runFake('api')).error!, /Please run \/login/);
  const capped = await runFake('budget');
  assert.match(capped.error!, /spending cap/);
  assert.equal(capped.status, 'failed');
  assert.equal(capped.costUsd, 0.5);
});

test('fails and stops when a requested skill did not load', async () => {
  const run = newRun();
  assert.match((await runFake('unloaded', {}, run)).error!, /didn't load plug:demo/);
});

test('timeout kills the whole process tree', async () => {
  const run = newRun();
  assert.match((await runFake('hang', { timeoutMs: 1500 }, run)).error!, /Timed out after 2 seconds/);
  await assertKilled(run);
});

test('abort kills the whole process tree', async () => {
  const run = newRun();
  const abort = new AbortController();
  const pids = path.join(workspaceDir(run.id, 'a'), 'pids.json');
  const running = runFake('hang', { signal: abort.signal }, run);
  while (!fs.existsSync(pids) || !fs.statSync(pids).size) await sleep(50);
  abort.abort();
  assert.match((await running).error!, /Stopped/);
  await assertKilled(run);
  assert.match((await runFake('ok', { signal: abort.signal })).error!, /Stopped/);
});

test('locates claude: missing, and through an npm .cmd shim', async (t) => {
  t.after(() => { process.env.TASTETEST_CLAUDE = fake; });
  process.env.TASTETEST_CLAUDE = path.join(root, 'missing');
  assert.match((await runFake('ok')).error!, /Claude Code not found/);
  const shim = path.join(root, 'claude.cmd');
  fs.writeFileSync(shim, '@IF EXIST "%dp0%\\node.exe" (SET "_prog=%dp0%\\node.exe")\r\n"%_prog%"  "%dp0%\\claude.mjs" %*\r\n');
  process.env.TASTETEST_CLAUDE = shim;
  if (process.platform === 'win32') assert.equal((await runFake('ok')).status, 'done');
});

test('buildArgs only adds what was asked for', () => {
  const base = buildArgs({});
  assert.equal(base[base.indexOf('--tools') + 1], 'Read,Write,Edit,Glob,Grep,Skill');
  assert.equal(base[base.indexOf('--allowedTools') + 1], 'Skill');
  const full = buildArgs({ model: 'haiku', effort: 'low', allowBash: true, maxBudgetUsd: 2 });
  assert.match(full[full.indexOf('--tools') + 1], /,Bash$/);
  assert.deepEqual(full.slice(-3), ['--model=haiku', '--effort=low', '--max-budget-usd=2']);
});

test('childEnv drops session variables and keeps auth and config', () => {
  const keep = {
    PATH: 'p', HTTPS_PROXY: 'x', ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: 'd',
    CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDE_CODE_USE_BEDROCK: '1',
  };
  const drop = {
    CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_MESSAGING_SOCKET: 's', CLAUDE_EFFORT: 'low', CLAUDE_PID: '1', AI_AGENT: 'x',
  };
  const env = childEnv({ ...keep, ...drop });
  for (const [name, value] of Object.entries(keep)) assert.equal(env[name], value);
  for (const name of Object.keys(drop)) assert.ok(!(name in env), name);
  assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1');
});

test('findEntry prefers the root index, then the shallowest, then any page', () => {
  const dir = path.join(root, 'entry');
  const add = (rel: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), '');
  };
  add('.claude/index.html');
  add('node_modules/x/index.html');
  assert.equal(findEntry(dir), null);
  add('b.html'); add('a.html');
  assert.equal(findEntry(dir), 'a.html');
  add('x/deep/index.html'); add('z/index.html');
  assert.equal(findEntry(dir), 'z/index.html');
  add('index.html');
  assert.equal(findEntry(dir), 'index.html');
});

test('forceSkills names only that side\'s skills in its prompt', async () => {
  const run = newRun();
  process.env.FAKE_MODE = 'ok';
  await Promise.all(KEYS.map((key) => runVariant(run, key, { forceSkills: true })));
  const [a, b] = [seen(run, 'a'), seen(run, 'b')];
  assert.match(a.stdin, /open this skill with the Skill tool.*: demo\n/);
  assert.doesNotMatch(b.stdin, /skill/i);
  assert.equal(a.stdin.replace(/\nBefore anything else.*/, ''), b.stdin);
  assert.deepEqual(a.argv, b.argv);
});
