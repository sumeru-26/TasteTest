import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Key } from '../src/store.ts';
import { createProgress, formatTokens, type Usage } from '../src/progress.ts';
import { buildArgs, runVariant } from '../src/runner.ts';
import { createRun, transcriptPath } from '../src/store.ts';

const sink = (isTTY: boolean) => ({ isTTY, columns: 80, text: '', write(s: string) { this.text += s; } });

delete process.env.NO_COLOR;

test('formats token counts', () => {
  assert.deepEqual([0, 999, 1000, 12_345, 123_456, 2_000_000].map(formatTokens), ['0', '999', '1.0k', '12.3k', '123k', '2.0M']);
});

test('piped output is plain, one line per change', () => {
  const out = sink(false);
  const p = createProgress({ out });
  p.onUsage({ key: 'a', output: 1200, input: 0, estimated: true, status: 'Thinking' });
  p.onThinking({ key: 'a', text: 'A warm \x1b[31mpal', done: false });
  p.onThinking({ key: 'a', text: 'ette', done: false });
  p.onThinking({ key: 'a', text: '', done: true });
  p.onEvent({ key: 'b', text: 'Writing index.html' });
  p.finish({ key: 'a', status: 'done', outputTokens: 1300 });
  p.stop();
  assert.equal(out.text, 'A: A warm palette | ~1.2k tokens\nB: Writing index.html | 0 tokens\nA: Done | 1.3k tokens\n');
});

test('a terminal gets two coloured lines, updated in place and never wrapped', () => {
  const out = sink(true);
  const p = createProgress({ out });
  p.onUsage({ key: 'a', output: 3602, input: 0, estimated: true, status: 'Thinking' });
  p.onThinking({ key: 'a', text: `First idea. Then ${'茶x'.repeat(100)}`, done: false });
  p.onUsage({ key: 'b', output: 10, input: 0, estimated: false, status: 'Writing index.html' });
  out.text = '';
  p.stop();
  const [a = '', b, rest] = out.text.split('\n');
  assert.match(a, /^\x1b\[2A\x1b\[91mA: Then 茶x.*… \| ~3\.6k tokens\x1b\[39m\x1b\[K$/);
  assert.equal(b, '\x1b[94mB: Writing index.html | 10 tokens\x1b[39m\x1b[K');
  assert.equal(rest, '');
  const plain = a.replace(/\x1b\[\d*[A-Km]/g, '');
  assert.ok([...plain].reduce((n, c) => n + (c === '茶' ? 2 : 1), 0) < 80);
});

test('reports usage and thinking from partial messages, and keeps them out of the transcript', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tastetest-progress-'));
  const fake = path.join(dir, 'fake.mjs');
  const ev = (event: object) => ({ type: 'stream_event', event });
  const messages = [
    { type: 'system', subtype: 'init', skills: [], model: 'fake' },
    ev({ type: 'message_start', message: { usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 50 } } }),
    ev({ type: 'content_block_start', content_block: { type: 'thinking' } }),
    ev({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Hmm.', estimated_tokens: 40 } }),
    ev({ type: 'content_block_stop' }),
    ev({ type: 'content_block_start', content_block: { type: 'tool_use', name: 'Write' } }),
    ev({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"file_path": "index' } }),
    ev({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '.html", "content": "' } }),
    ev({ type: 'message_delta', usage: { output_tokens: 75 } }),
    { type: 'result', subtype: 'success', is_error: false, usage: { output_tokens: 75 } },
  ];
  fs.writeFileSync(fake, `import fs from 'node:fs'; fs.writeFileSync('index.html', 'x');
    for (const m of ${JSON.stringify(messages)}) console.log(JSON.stringify(m));`);
  Object.assign(process.env, { TASTETEST_HOME: dir, TASTETEST_CLAUDE: fake });
  t.after(() => {
    delete process.env.TASTETEST_HOME;
    delete process.env.TASTETEST_CLAUDE;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = createRun({ prompt: 'x', skillsA: [], skillsB: [] });
  const usage: (Usage & { key: Key })[] = [];
  let thoughts = '';
  await runVariant(run, 'a', { onUsage: (u) => usage.push(u), onThinking: ({ text }) => { thoughts += text; } });
  assert.equal(run.variants.a.status, 'done', run.variants.a.error ?? '');
  assert.equal(thoughts, 'Hmm.');
  assert.ok(usage.some((u) => u.status === 'Thinking' && u.output === 40 && u.estimated));
  assert.deepEqual(usage.at(-1), { key: 'a', output: 75, input: 152, estimated: false, status: 'Writing index.html' });
  const transcript = fs.readFileSync(transcriptPath(run.id, 'a'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { type: string });
  assert.deepEqual(transcript.map((m) => m.type), ['system', 'result']);
});

test('still builds if Claude Code no longer knows the thinking flag', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tastetest-flag-'));
  const fake = path.join(dir, 'fake.mjs');
  fs.writeFileSync(fake, `import fs from 'node:fs';
    if (process.argv.includes('--thinking-display')) { console.error("error: unknown option '--thinking-display'"); process.exit(1); }
    fs.writeFileSync('index.html', 'x');
    console.log(JSON.stringify({ type: 'system', subtype: 'init', skills: [] }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }));`);
  Object.assign(process.env, { TASTETEST_HOME: dir, TASTETEST_CLAUDE: fake });
  t.after(() => {
    delete process.env.TASTETEST_HOME;
    delete process.env.TASTETEST_CLAUDE;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.ok(buildArgs({}).includes('--thinking-display'));
  const run = createRun({ prompt: 'x', skillsA: [], skillsB: [] });
  await runVariant(run, 'a');
  assert.equal(run.variants.a.status, 'done', run.variants.a.error ?? '');
});
