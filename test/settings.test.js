import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { editSettings, loadSettings } from '../src/settings.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tastetest-settings-'));
process.env.TASTETEST_HOME = home;
const file = path.join(home, 'settings.json');
beforeEach(() => fs.rmSync(file, { force: true }));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const UP = '\x1b[A', DOWN = '\x1b[B', ENTER = '\r', ESC = '\x1b';
async function drive(keys) {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  let text = '';
  output.on('data', (d) => { text += d; });
  const done = editSettings({ input, output });
  for (const key of keys) {
    await sleep(20);
    input.write(key);
    if (key === ESC) await sleep(600); // readline waits to see whether Esc starts a sequence
  }
  await done;
  return text;
}

test('arrow keys pick each setting, including none for budget and timeout', async () => {
  fs.writeFileSync(file, JSON.stringify({ budget: 5 }));
  await drive([
    ENTER, DOWN, DOWN, ENTER,             // model: opus
    DOWN, ENTER, UP, ENTER,               // effort: wraps round to max
    DOWN, ENTER, UP, UP, UP, ENTER,       // budget: $5 up to none
    DOWN, ENTER, UP, UP, UP, ENTER,       // timeout: 30 up to none
    DOWN, ENTER,                          // done
  ]);
  assert.deepEqual(loadSettings(), { model: 'opus', effort: 'max', budget: null, timeout: null });
});

test('custom values are checked, and Esc changes nothing', async () => {
  const text = await drive([DOWN, DOWN, ENTER, UP, ENTER, 'lots\r', '2.5\r', DOWN, ENTER, UP, ESC, ESC]);
  assert.match(text, /Budget must be a positive number, got "lots"/);
  assert.deepEqual(loadSettings(), { model: null, effort: null, budget: 2.5, timeout: 30 });
});

test('runs use saved settings, and flags override them', () => {
  const skill = path.join(home, 'demo');
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: demo\ndescription: d\n---\n');
  const fake = path.join(home, 'fake.mjs');
  fs.writeFileSync(fake, `import fs from 'node:fs';
    fs.writeFileSync('index.html', 'x');
    fs.writeFileSync(${JSON.stringify(path.join(home, 'argv.json'))}, JSON.stringify(process.argv));
    const skills = fs.existsSync('.claude/skills') ? ['demo'] : [];
    console.log(JSON.stringify({ type: 'system', subtype: 'init', skills }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }));`);
  const run = (...flags) => {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/tastetest.js', import.meta.url)), 'x', '--a', skill, ...flags],
      { encoding: 'utf8', timeout: 20_000, env: { ...process.env, TASTETEST_CLAUDE: fake } });
    assert.equal(r.status, 0, r.stderr);
    return { out: r.stdout, argv: JSON.parse(fs.readFileSync(path.join(home, 'argv.json'))) };
  };
  fs.writeFileSync(file, JSON.stringify({ model: 'opus', effort: 'low', budget: 2, timeout: null }));
  const saved = run();
  assert.match(saved.out, /Model: opus \| Effort: low \| Budget: \$2 \| Timeout: None/);
  for (const arg of ['--model=opus', '--effort=low', '--max-budget-usd=2']) assert.ok(saved.argv.includes(arg), arg);
  const flagged = run('--model', 'haiku', '--effort', 'default', '--budget', 'none', '--timeout', '5').argv;
  assert.ok(flagged.includes('--model=haiku'));
  assert.ok(!flagged.some((a) => /^--(effort|max-budget)/.test(a)));
});

test('a damaged settings file is explained', () => {
  fs.writeFileSync(file, '{oops');
  assert.throws(loadSettings, /Can't read .*settings\.json/);
  fs.writeFileSync(file, '{"timeout": -1}');
  assert.throws(loadSettings, /timeout in .* must be a positive number/);
});
