// Saved defaults for model, effort, budget and timeout. null means "not set" or "no limit".
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './store.js';
import { ask, select } from './terminal.js';

const DEFAULTS = { model: null, effort: null, budget: null, timeout: 30 };
const file = () => path.join(homeDir(), 'settings.json');

export function positive(value, name) {
  const n = Number(value);
  if (value === '' || !Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${value}"`);
  return n;
}

export function loadSettings() {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return { ...DEFAULTS };
    throw new Error(`Can't read ${file()}: ${e.message}. Fix or delete it`);
  }
  const settings = { ...DEFAULTS, ...saved };
  for (const key of ['budget', 'timeout']) if (settings[key] !== null) positive(settings[key], `${key} in ${file()}`);
  return settings;
}

function saveSettings(settings) {
  fs.mkdirSync(homeDir(), { recursive: true });
  fs.writeFileSync(file(), `${JSON.stringify(settings, null, 2)}\n`);
}

const minutes = (n) => `${n} minute${n === 1 ? '' : 's'}`;
const FIELDS = {
  model: {
    label: 'Model', title: 'Model for both sides', values: [null, 'fable', 'opus', 'sonnet', 'haiku'],
    show: (v) => v ?? "Claude Code's default",
    custom: 'Other model...', question: 'Model name: ', parse: (text) => text,
  },
  effort: {
    label: 'Effort', title: 'Effort for both sides', values: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
    show: (v) => v ?? "Claude Code's default",
  },
  budget: {
    label: 'Budget', title: 'Spending cap per side', values: [null, 1, 2, 5, 10, 20],
    show: (v) => (v === null ? 'None' : `$${v}`),
    custom: 'Other amount...', question: 'Budget in US dollars: ', parse: (text) => positive(text.replace(/^\$/, ''), 'Budget'),
  },
  timeout: {
    label: 'Timeout', title: 'Time limit per side', values: [null, 10, 20, 30, 60, 120],
    show: (v) => (v === null ? 'None' : minutes(v)),
    custom: 'Other time...', question: 'Timeout in minutes: ', parse: (text) => positive(text, 'Timeout'),
  },
};

export const describeSettings = (settings) =>
  Object.entries(FIELDS).map(([key, f]) => `${f.label}: ${f.show(settings[key])}`);

/** Returns the new value, or undefined to leave it as it is. */
async function choose(field, value, io) {
  // A saved custom value gets its own row, so it can be seen and kept.
  const values = field.values.includes(value) ? field.values : [...field.values, value];
  const rows = [...values.map(field.show), ...(field.custom ? [field.custom] : [])];
  const picked = await select(field.title, rows, { index: values.indexOf(value), ...io });
  if (picked === null) return undefined;
  if (picked < values.length) return values[picked];
  for (;;) {
    const text = await ask(field.question, io);
    if (!text) return undefined;
    try { return field.parse(text); } catch (err) { io.output.write(`${err.message}\n`); }
  }
}

export async function editSettings({ input = process.stdin, output = process.stdout } = {}) {
  const io = { input, output };
  const settings = loadSettings();
  if (!input.isTTY || !output.isTTY) {
    output.write(`${describeSettings(settings).join('\n')}\n`);
    return;
  }
  const keys = Object.keys(FIELDS);
  let index = 0;
  for (;;) {
    const rows = keys.map((key) => `${FIELDS[key].label.padEnd(9)}${FIELDS[key].show(settings[key])}`);
    index = await select('Settings', [...rows, 'Done'], { index, ...io });
    if (index === null || index === keys.length) break;
    const value = await choose(FIELDS[keys[index]], settings[keys[index]], io);
    if (value === undefined) continue;
    settings[keys[index]] = value;
    saveSettings(settings);
  }
  output.write(`${describeSettings(settings).join('\n')}\n`);
}
