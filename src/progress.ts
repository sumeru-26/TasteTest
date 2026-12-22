// Terminal output for a running comparison: one line per side, updated in place.
// When output is piped there is nothing to update, so each change gets its own line.
import { stripVTControlCharacters } from 'node:util';
import { KEYS, type Key, type Variant } from './store.ts';

/** The parts of a terminal stream this needs; piped output has no columns. */
export interface Output {
  isTTY?: boolean;
  columns?: number;
  write(text: string): unknown;
}

export interface Usage {
  status: string;
  output: number;
  input: number;
  /** True until the current message ends and its exact count is known. */
  estimated: boolean;
}
export interface Thinking {
  text: string;
  done: boolean;
}
/** What a running side reports while it works. */
export interface RunListener {
  onEvent(event: { key: Key; text: string }): void;
  onUsage(event: { key: Key } & Usage): void;
  onThinking(event: { key: Key } & Thinking): void;
}
export interface Progress extends RunListener {
  log(text: string): void;
  finish(variant: Pick<Variant, 'key' | 'outputTokens' | 'status'>): void;
  stop(): void;
}

interface SideState {
  action: string;
  thought: string;
  thoughtDone: boolean;
  thoughtUntil: number;
  tokens: number;
  estimated: boolean;
  finished: boolean;
}

const COLORS: Record<Key, number> = { a: 91, b: 94 }; // bright red and bright blue; plain blue is hard to read on black
const THOUGHT_MS = 2500; // keep a thought readable when an action follows straight away

export const paint = (key: Key, text: string, out: Output = process.stdout): string =>
  out.isTTY && !process.env.NO_COLOR ? `\x1b[${COLORS[key]}m${text}\x1b[39m` : text;

export const formatTokens = (n: number): string =>
  n < 1000 ? String(n) : n < 999_500 ? `${(n / 1000).toFixed(n < 99_950 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`;

// Model text must not be able to move the cursor or recolour the terminal.
const clean = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
const lastSentence = (text: string) => clean(text).split(/(?<=[.!?])\s+/).at(-1) ?? '';

// A line that wraps would break the in-place update, so count wide characters as two columns.
const charWidth = (c: string) => (c.codePointAt(0)! >= 0x1100 ? 2 : 1);
export function fit(text: string, columns: number): string {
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

export function createProgress({ out = process.stdout }: { out?: Output } = {}): Progress {
  const live = !!out.isTTY;
  const newSide = (): SideState => ({
    action: 'Starting', thought: '', thoughtDone: false, thoughtUntil: 0, tokens: 0, estimated: false, finished: false,
  });
  const sides: Record<Key, SideState> = { a: newSide(), b: newSide() };
  let drawn = false;

  const current = (s: SideState) => {
    const showThought = s.thought && !s.finished && (Date.now() < s.thoughtUntil || s.action === 'Thinking');
    return showThought ? lastSentence(s.thought) : s.action;
  };
  const line = (key: Key, text: string) => {
    const s = sides[key];
    const head = `${key.toUpperCase()}: `;
    const tail = ` | ${s.estimated ? '~' : ''}${formatTokens(s.tokens)} tokens`;
    const room = live ? Math.max((out.columns || 80) - 1 - head.length - tail.length, 1) : Infinity;
    return paint(key, head + fit(clean(text), room) + tail, out);
  };
  const draw = (above = '') => {
    const up = drawn ? `\x1b[${KEYS.length}A` : '';
    out.write(up + above + KEYS.map((k) => `${line(k, current(sides[k]))}\x1b[K\n`).join(''));
    drawn = true;
  };

  const timer = live ? setInterval(draw, 100) : undefined;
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
