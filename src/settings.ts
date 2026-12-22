// Saved defaults for model, effort, budget and timeout. null means "not set" or "no limit".
import fs from 'node:fs';
import path from 'node:path';
import { homeDir, isErrno, messageOf } from './store.ts';
import { ask, select, type Terminal } from './terminal.ts';

export interface Settings {
  model: string | null;
  effort: string | null;
  /** US dollars per side. */
  budget: number | null;
  /** Minutes per side. */
  timeout: number | null;
}

interface Field<T> {
  label: string;
  title: string;
  values: readonly T[];
  show(value: T): string;
  /** Lets the user type a value that is not in the list. */
  custom?: { label: string; question: string; parse(text: string): T };
}

const DEFAULTS: Settings = { model: null, effort: null, budget: null, timeout: 30 };
const file = () => path.join(homeDir(), 'settings.json');

export function positive(value: string | number, name: string): number {
  const n = Number(value);
  if (value === '' || !Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${value}"`);
  return n;
}

export function loadSettings(): Settings {
  let saved: Partial<Settings>;
  try {
    saved = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<Settings>;
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return { ...DEFAULTS };
    throw new Error(`Can't read ${file()}: ${messageOf(e)}. Fix or delete it`);
  }
  const settings = { ...DEFAULTS, ...saved };
  for (const key of ['budget', 'timeout'] as const) {
    const value = settings[key];
    if (value !== null) positive(value, `${key} in ${file()}`);
  }
  return settings;
}

function saveSettings(settings: Settings): void {
  fs.mkdirSync(homeDir(), { recursive: true });
  fs.writeFileSync(file(), `${JSON.stringify(settings, null, 2)}\n`);
}

const minutes = (n: number) => `${n} minute${n === 1 ? '' : 's'}`;
const FIELDS: { [K in keyof Settings]: Field<Settings[K]> } = {
  model: {
    label: 'Model', title: 'Model for both sides', values: [null, 'fable', 'opus', 'sonnet', 'haiku'],
    show: (v) => v ?? "Claude Code's default",
    custom: { label: 'Other model...', question: 'Model name: ', parse: (text) => text },
  },
  effort: {
    label: 'Effort', title: 'Effort for both sides', values: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
    show: (v) => v ?? "Claude Code's default",
  },
  budget: {
    label: 'Budget', title: 'Spending cap per side', values: [null, 1, 2, 5, 10, 20],
    show: (v) => (v === null ? 'None' : `$${v}`),
    custom: { label: 'Other amount...', question: 'Budget in US dollars: ', parse: (text) => positive(text.replace(/^\$/, ''), 'Budget') },
  },
  timeout: {
    label: 'Timeout', title: 'Time limit per side', values: [null, 10, 20, 30, 60, 120],
    show: (v) => (v === null ? 'None' : minutes(v)),
    custom: { label: 'Other time...', question: 'Timeout in minutes: ', parse: (text) => positive(text, 'Timeout') },
  },
};

const FIELD_KEYS = Object.keys(FIELDS) as (keyof Settings)[];
const showField = <K extends keyof Settings>(settings: Settings, key: K) => (FIELDS[key] as Field<Settings[K]>).show(settings[key]);

export const describeSettings = (settings: Settings): string[] =>
  FIELD_KEYS.map((key) => `${FIELDS[key].label}: ${showField(settings, key)}`);

/** Returns the new value, or undefined to leave it as it is. */
async function choose<T>(field: Field<T>, value: T, io: Terminal): Promise<T | undefined> {
  // A saved custom value gets its own row, so it can be seen and kept.
  const values = field.values.includes(value) ? field.values : [...field.values, value];
  const rows = [...values.map(field.show), ...(field.custom ? [field.custom.label] : [])];
  const picked = await select(field.title, rows, { index: values.indexOf(value), io });
  if (picked === null) return undefined;
  if (picked < values.length || !field.custom) return values[picked];
  for (;;) {
    const text = await ask(field.custom.question, io);
    if (!text) return undefined;
    try { return field.custom.parse(text); } catch (err) { io.output.write(`${messageOf(err)}\n`); }
  }
}

async function editField<K extends keyof Settings>(settings: Settings, key: K, io: Terminal): Promise<void> {
  const value = await choose<Settings[K]>(FIELDS[key], settings[key], io);
  if (value === undefined) return;
  settings[key] = value;
  saveSettings(settings);
}

export async function editSettings(io: Terminal = { input: process.stdin, output: process.stdout }): Promise<void> {
  const settings = loadSettings();
  let index: number | null = 0;
  while (io.input.isTTY && io.output.isTTY) {
    const rows = FIELD_KEYS.map((key) => `${FIELDS[key].label.padEnd(9)}${showField(settings, key)}`);
    index = await select('Settings', [...rows, 'Done'], { index, io });
    const key = index === null ? undefined : FIELD_KEYS[index];
    if (index === null || !key) break;
    await editField(settings, key, io);
  }
  io.output.write(`${describeSettings(settings).join('\n')}\n`);
}
