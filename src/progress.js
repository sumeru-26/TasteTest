// Terminal output for a running comparison: one line per side, updated in place.
// When output is piped there is nothing to update, so each change gets its own line.
import { stripVTControlCharacters } from 'node:util';

const COLORS = { a: 91, b: 94 }; // bright red and bright blue; plain blue is hard to read on black
const THOUGHT_MS = 2500; // keep a thought readable when an action follows straight away

export const paint = (key, text, out = process.stdout) =>
  out.isTTY && !process.env.NO_COLOR ? `\x1b[${COLORS[key]}m${text}\x1b[39m` : text;

export const formatTokens = (n) =>
  n < 1000 ? String(n) : n < 999_500 ? `${(n / 1000).toFixed(n < 99_950 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`;

// Model text must not be able to move the cursor or recolour the terminal.
const clean = (text) => stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
const lastSentence = (text) => clean(text).split(/(?<=[.!?])\s+/).at(-1);

// A line that wraps would break the in-place update, so count wide characters as two columns.
const charWidth = (c) => (c.codePointAt(0) >= 0x1100 ? 2 : 1);
export function fit(text, columns) {
  const chars = [...text];
  if (chars.reduce((n, c) => n + charWidth(c), 0) <= columns) return text;
  let kept = '';
  let used = 1;
  for (const c of chars) {
    used += charWidth(c);
    if (used > columns) break;
    kept += c;
  }
  return `${kept.trimEnd()}…`;
}

export function createProgress({ out = process.stdout, keys = ['a', 'b'] } = {}) {
  const live = !!out.isTTY;
  const sides = Object.fromEntries(keys.map((k) => [k, {
    action: 'Starting', thought: '', thoughtDone: false, thoughtUntil: 0, tokens: 0, estimated: false, finished: false,
  }]));
  let drawn = false;

  const current = (s) => {
    const showThought = s.thought && !s.finished && (Date.now() < s.thoughtUntil || s.action === 'Thinking');
    return showThought ? lastSentence(s.thought) : s.action;
  };
  const line = (key, text) => {
    const s = sides[key];
    const head = `${key.toUpperCase()}: `;
    const tail = ` | ${s.estimated ? '~' : ''}${formatTokens(s.tokens)} tokens`;
    const room = live ? Math.max((out.columns || 80) - 1 - head.length - tail.length, 1) : Infinity;
    return paint(key, head + fit(clean(text), room) + tail, out);
  };
  const draw = (above = '') => {
    const up = drawn ? `\x1b[${keys.length}A` : '';
    out.write(up + above + keys.map((k) => `${line(k, current(sides[k]))}\x1b[K\n`).join(''));
    drawn = true;
  };

  const timer = live ? setInterval(draw, 100, '') : null;
  if (live) draw();
  return {
    log(text) {
      if (live) draw(`${text}\x1b[K\n`);
      else out.write(`${text}\n`);
    },
    onEvent({ key, text }) {
      sides[key].action = text;
      if (!live) out.write(`${line(key, text)}\n`);
    },
    onUsage({ key, status, output, estimated }) {
      Object.assign(sides[key], { action: status, tokens: output, estimated });
    },
    onThinking({ key, text, done }) {
      const s = sides[key];
      if (text) {
        s.thought = s.thoughtDone ? text : s.thought + text;
        s.thoughtUntil = Date.now() + THOUGHT_MS;
      }
      if (done && !live && s.thought && !s.thoughtDone) out.write(`${line(key, s.thought)}\n`);
      s.thoughtDone = done;
    },
    finish({ key, status, outputTokens }) {
      const s = sides[key];
      Object.assign(s, { action: status === 'done' ? 'Done' : 'Failed', tokens: outputTokens ?? s.tokens, estimated: s.estimated && outputTokens === null, finished: true });
      if (!live) out.write(`${line(key, s.action)}\n`);
    },
    stop() {
      clearInterval(timer);
      if (live) draw();
    },
  };
}
