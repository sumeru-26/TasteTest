import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/tastetest.js', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tastetest-cli-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const skill = path.join(root, 'demo');
fs.mkdirSync(skill);
fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: demo\ndescription: demo\n---\n');
const fake = path.join(root, 'fake.mjs');
fs.writeFileSync(fake, `import fs from 'node:fs';
  const skills = fs.existsSync('.claude/skills') ? fs.readdirSync('.claude/skills') : [];
  fs.writeFileSync('index.html', 'x');
  console.log(JSON.stringify({ type: 'system', subtype: 'init', skills }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }));`);
const cli = (args: string[], input?: string) => spawnSync(process.execPath, [bin, ...args], {
  input, encoding: 'utf8', timeout: 20_000,
  env: { ...process.env, TASTETEST_HOME: path.join(root, 'home'), TASTETEST_CLAUDE: fake },
});

test('asks for a missing prompt and uses the answer', () => {
  const r = cli(['--a', skill], 'a tea shop page\n');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Prompt: /);
  assert.match(cli(['list']).stdout, /a tea shop page/);
});

test('rejects an empty or missing answer', () => {
  assert.match(cli(['--a', skill], '\n').stderr, /The prompt is empty/);
  const r = cli(['--a', skill], '');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No prompt given/);
});

test('checks skills before asking, and does not ask when a prompt is given', () => {
  const r = cli(['--a', './missing-skill'], 'x\n');
  assert.match(r.stderr, /No SKILL\.md found/);
  assert.doesNotMatch(r.stdout, /Prompt:/);
  assert.doesNotMatch(cli(['a page', '--a', skill]).stdout, /Prompt:/);
  assert.match(cli([]).stdout, /Usage/);
});
