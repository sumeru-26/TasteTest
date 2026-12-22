import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverSkills, installSkills, resolveSkill } from '../src/skills.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tastetest-skills-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const cwd = path.join(root, 'project');
const claudeDir = path.join(root, 'config');
const opts = { cwd, claudeDir };

function skill(...parts: string[]) {
  const dir = path.join(root, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${path.basename(dir)}\ndescription: test\n---\n`);
  return dir;
}

const shared = skill('project', '.claude', 'skills', 'shared');
skill('config', 'skills', 'shared');
const mine = skill('config', 'skills', 'mine');
const synced = skill('config', 'skills', 'synced', 'account', 'docs');
skill('config', 'skills', 'synced', 'account', '.staging', 'stale');
skill('config', 'skills', '.trash', 'deleted');
const design = skill('cache', 'ui', 'skills', 'design');
skill('cache', 'ui', 'skills', 'dup');
skill('cache', 'other', 'skills', 'dup');
const custom = skill('cache', 'other', 'extra', 'custom');
skill('cache', 'elsewhere', 'skills', 'hidden');
skill('config', 'plugins', 'marketplaces', 'm', 'plugins', 'p', 'skills', 'not-installed');
fs.mkdirSync(path.join(root, 'cache', 'other', '.claude-plugin'));
fs.writeFileSync(path.join(root, 'cache', 'other', '.claude-plugin', 'plugin.json'), '{"skills":"./extra"}');
fs.writeFileSync(path.join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
  version: 2,
  plugins: {
    'ui@market': [{ scope: 'user', installPath: path.join(root, 'cache', 'ui') }],
    'other@market': [{ scope: 'project', projectPath: cwd, installPath: path.join(root, 'cache', 'other') }],
    'elsewhere@market': [{ scope: 'project', projectPath: path.join(root, 'x'), installPath: path.join(root, 'cache', 'elsewhere') }],
  },
}));

test('discovers project, personal, synced and installed plugin skills', () => {
  const found = discoverSkills(opts);
  assert.deepEqual(found.map((s) => `${s.origin} ${s.name}`), [
    'project shared', 'personal mine', 'personal docs',
    'plugin ui:design', 'plugin ui:dup', 'plugin other:dup', 'plugin other:custom',
  ]);
  assert.equal(found[0].source, shared);
  assert.equal(found[2].source, synced);
  assert.equal(found[6].source, custom);
});

test('respects CLAUDE_CONFIG_DIR and tolerates missing folders', () => {
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  try {
    assert.ok(discoverSkills({ cwd: root }).some((s) => s.name === 'mine'));
    process.env.CLAUDE_CONFIG_DIR = path.join(root, 'nowhere');
    assert.deepEqual(discoverSkills({ cwd: root }), []);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

test('resolves names, bare plugin names and paths', () => {
  assert.deepEqual(resolveSkill('mine', opts), { name: 'mine', source: mine });
  assert.deepEqual(resolveSkill('ui:design', opts), { name: 'ui:design', source: design });
  assert.deepEqual(resolveSkill('design', opts), { name: 'ui:design', source: design });
  assert.deepEqual(resolveSkill(mine, opts), { name: 'mine', source: mine });
  assert.deepEqual(resolveSkill('../config/skills/mine/SKILL.md', opts), { name: 'mine', source: mine });
});

test('explains unknown and ambiguous skills', () => {
  assert.throws(() => resolveSkill('nope', opts), /"nope" not found.*tastetest skills/);
  assert.throws(() => resolveSkill('./nope', opts), /No SKILL\.md found at \.\/nope/);
  assert.throws(() => resolveSkill('dup', opts), /ambiguous.*ui:dup, other:dup/);
});

test('installs skills, following links and skipping .git and node_modules', () => {
  const source = skill('src', 'demo');
  const linked = path.join(root, 'linked');
  for (const dir of [path.join(source, '.git'), path.join(source, 'node_modules'), path.join(source, 'refs'), linked]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'file.txt'), 'x');
  }
  fs.symlinkSync(linked, path.join(source, 'link'), 'junction');
  fs.symlinkSync(source, path.join(source, 'loop'), 'junction');
  const workspace = path.join(root, 'ws');
  installSkills([{ name: 'plug:demo', source }, { name: 'my skill', source: mine }], workspace);
  const out = path.join(workspace, '.claude', 'skills');
  assert.deepEqual(fs.readdirSync(out).sort(), ['demo', 'my-skill']);
  assert.deepEqual(fs.readdirSync(path.join(out, 'demo')).sort(), ['SKILL.md', 'link', 'refs']);
  assert.ok(!fs.lstatSync(path.join(out, 'demo', 'link')).isSymbolicLink());
  assert.ok(fs.existsSync(path.join(out, 'demo', 'link', 'file.txt')));
});

test('rejects skills that install under the same name', () => {
  const workspace = path.join(root, 'clash');
  assert.throws(() => installSkills([{ name: 'a:x', source: mine }, { name: 'b:X', source: mine }], workspace), /both install as/);
  assert.ok(!fs.existsSync(workspace));
});
