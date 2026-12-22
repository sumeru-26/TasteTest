// Runs live on disk as <home>/runs/<id>/{run.json, a/, b/, a.jsonl, b.jsonl}.
// a/ and b/ are the workspaces Claude builds in; *.jsonl are raw transcripts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Key, Status, Vote } from './api.ts';

export type { Key, Status, Vote };
export const KEYS: readonly Key[] = ['a', 'b'];

export interface SkillRef {
  name: string;
  /** Absolute path of the skill folder. */
  source: string;
}

export interface Variant {
  key: Key;
  /** Skills under test; empty for the baseline. */
  skills: SkillRef[];
  status: Status;
  /** Human-readable reason when failed. */
  error: string | null;
  /** Skills Claude actually opened. */
  usedSkills: string[];
  /** Site entry relative to the workspace, '/'-separated, e.g. 'index.html'. */
  entry: string | null;
  /** Model id reported by the session. */
  model: string | null;
  costUsd: number | null;
  durationMs: number | null;
  turns: number | null;
  outputTokens: number | null;
}

export interface Run {
  id: string;
  /** ISO date. */
  createdAt: string;
  prompt: string;
  /** Hide which side is which until revealed. */
  blind: boolean;
  /** Left-to-right display order. */
  order: Key[];
  vote: Vote | null;
  revealed: boolean;
  variants: Record<Key, Variant>;
}

interface NewRun {
  prompt: string;
  skillsA: SkillRef[];
  skillsB: SkillRef[];
  blind?: boolean;
}

export const isErrno = (e: unknown, ...codes: string[]): boolean =>
  e instanceof Error && codes.includes((e as NodeJS.ErrnoException).code ?? '');
export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const homeDir = (): string => process.env.TASTETEST_HOME || path.join(os.homedir(), '.tastetest');
export const runsDir = (): string => path.join(homeDir(), 'runs');

const ID = /^[a-z0-9][a-z0-9-]*$/;

export function runDir(id: string): string {
  if (!ID.test(id)) throw new Error(`Invalid run id: ${id}`);
  return path.join(runsDir(), id);
}
export const workspaceDir = (id: string, key: Key): string => path.join(runDir(id), key);
export const transcriptPath = (id: string, key: Key): string => path.join(runDir(id), `${key}.jsonl`);

export function createRun({ prompt, skillsA, skillsB, blind = true }: NewRun): Run {
  const now = new Date();
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const id = `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
  const variant = (key: Key, skills: SkillRef[]): Variant => ({
    key, skills, status: 'pending', error: null, usedSkills: [], entry: null, model: null,
    costUsd: null, durationMs: null, turns: null, outputTokens: null,
  });
  const run: Run = {
    id, createdAt: now.toISOString(), prompt, blind,
    order: blind && crypto.randomInt(2) ? ['b', 'a'] : ['a', 'b'],
    vote: null, revealed: !blind,
    variants: { a: variant('a', skillsA), b: variant('b', skillsB) },
  };
  for (const key of KEYS) fs.mkdirSync(workspaceDir(id, key), { recursive: true });
  saveRun(run);
  return run;
}

export function saveRun(run: Run): void {
  const file = path.join(runDir(run.id), 'run.json');
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(run, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

export function loadRun(id: string): Run {
  let text: string;
  try {
    text = fs.readFileSync(path.join(runDir(id), 'run.json'), 'utf8');
  } catch (e) {
    if (isErrno(e, 'ENOENT')) throw new Error(`No run found with id ${id}`);
    throw e;
  }
  return JSON.parse(text) as Run;
}

/** Newest first; unreadable runs are skipped. */
export function listRuns(): Run[] {
  let names: string[];
  try { names = fs.readdirSync(runsDir()); } catch { return []; }
  return names.filter((n) => ID.test(n)).sort().reverse().flatMap((id) => {
    try { return [loadRun(id)]; } catch { return []; }
  });
}
