import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import type { SkillRef } from '../src/store.ts';
import { fakeTerminal, type FakeTerminal } from './fake-terminal.ts';
import { pickSkills } from '../src/picker.ts';
import { select } from '../src/terminal.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tastetest-picker-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const addSkill = (dir: string) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: x\n---\n');
  return dir;
};
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
for (const name of ['one', 'two', 'three']) addSkill(path.join(root, 'claude', 'skills', name));
const extra = addSkill(path.join(root, 'my extra'));

const UP = '\x1b[A', DOWN = '\x1b[B', ENTER = '\r', ESC = '\x1b';
async function drive<T>(start: (io: FakeTerminal) => Promise<T>, keys: string[], rows?: number) {
  const io = fakeTerminal({ columns: 200, rows });
  const result = start(io);
  for (const key of keys) {
    await sleep(20);
    io.type(key);
    if (key === ESC) await sleep(600);
  }
  return { result: await result, text: stripVTControlCharacters(io.text()) };
}
const pick = (keys: string[]) => drive((io) => pickSkills(io), keys);
const labels = (skills: SkillRef[]) => skills.map((s) => s.name);

// List order: one, three, two, Specify path, Done
test('checks several skills, unchecks, and leaves a side empty', async () => {
  const { result } = await pick([
    ENTER, DOWN, ENTER, DOWN, ENTER, UP, ENTER, UP, UP, ENTER, // one and two; three was unchecked again
    UP, ENTER, // B: straight to Done
  ]);
  assert.deepEqual(labels(result.a), ['one', 'two']);
  assert.deepEqual(result.b, []);
});

test('a specified path joins the list, checked and labelled as typed', async () => {
  const { result, text } = await pick([
    UP, UP, ENTER, './nowhere\r', `"${extra}"\r`, DOWN, DOWN, ENTER,
    UP, ENTER,
  ]);
  assert.deepEqual(result.a, [{ name: 'my extra', source: extra }]);
  assert.match(text, /No SKILL\.md found at \.\/nowhere/);
  assert.ok(text.includes(`> [✓] ${extra}`), text);
});

test('does not go on with identical sides', async () => {
  const { result, text } = await pick([ENTER, UP, ENTER, ENTER, UP, ENTER, DOWN, ENTER, UP, UP, ENTER]);
  assert.match(text, /Skills for B \(A has one\)/);
  assert.match(text, /Both sides have the same skills/);
  assert.deepEqual(labels(result.b), ['one', 'three']);
});

test('Esc on B goes back to A with its choice kept', async () => {
  const { result } = await pick([ENTER, UP, ENTER, ESC, DOWN, ENTER, UP, UP, ENTER, UP, ENTER]);
  assert.deepEqual(labels(result.a), ['one', 'three']);
});

test('a long menu never draws more lines than the terminal has', async () => {
  const options = Array.from({ length: 30 }, (_, i) => `item ${i}`);
  const { result, text } = await drive((io) => select('Long', options, { io }), [...Array<string>(12).fill(DOWN), ENTER], 12);
  assert.equal(result, 12);
  for (const frame of text.split('Long').slice(1)) assert.ok(frame.split('\n').length <= 12);
  assert.match(text, /\d+ more above[\s\S]*> item 12[\s\S]*\d+ more below/);
});
