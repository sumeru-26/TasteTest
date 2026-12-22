// Runs live on disk as <home>/runs/<id>/{run.json, a/, b/, a.jsonl, b.jsonl}.
// a/ and b/ are the workspaces Claude builds in; *.jsonl are raw transcripts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * @typedef {{name: string, source: string}} SkillRef  source = absolute path of the skill folder
 *
 * @typedef {object} Variant
 * @property {'a'|'b'} key
 * @property {SkillRef[]} skills        skills under test (empty = baseline)
 * @property {'pending'|'running'|'done'|'failed'} status
 * @property {string|null} error        human-readable reason when failed
 * @property {string[]} usedSkills      skills Claude actually invoked
 * @property {string|null} entry        site entry relative to workspace, '/'-separated, e.g. 'index.html'
 * @property {string|null} model        model id reported by the session
 * @property {number|null} costUsd
 * @property {number|null} durationMs
 * @property {number|null} turns
 * @property {number|null} outputTokens
 *
 * @typedef {object} Run
 * @property {string} id
 * @property {string} createdAt         ISO date
 * @property {string} prompt
 * @property {boolean} blind            hide which side is which until revealed
 * @property {('a'|'b')[]} order        left-to-right display order
 * @property {'a'|'b'|'tie'|null} vote
 * @property {boolean} revealed
 * @property {{a: Variant, b: Variant}} variants
 */

export const homeDir = () => process.env.TASTETEST_HOME || path.join(os.homedir(), '.tastetest');
export const runsDir = () => path.join(homeDir(), 'runs');

const ID = /^[a-z0-9][a-z0-9-]*$/;

export function runDir(id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error(`Invalid run id: ${id}`);
  return path.join(runsDir(), id);
}
export const workspaceDir = (id, key) => path.join(runDir(id), key);
export const transcriptPath = (id, key) => path.join(runDir(id), `${key}.jsonl`);

/** @returns {Run} */
export function createRun({ prompt, skillsA, skillsB, blind = true }) {
  const now = new Date();
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const id = `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
  const variant = (key, skills) => ({
    key, skills, status: 'pending', error: null, usedSkills: [], entry: null, model: null,
    costUsd: null, durationMs: null, turns: null, outputTokens: null,
  });
  const run = {
    id, createdAt: now.toISOString(), prompt, blind,
    order: blind && crypto.randomInt(2) ? ['b', 'a'] : ['a', 'b'],
    vote: null, revealed: !blind,
    variants: { a: variant('a', skillsA), b: variant('b', skillsB) },
  };
  for (const key of ['a', 'b']) fs.mkdirSync(workspaceDir(id, key), { recursive: true });
  saveRun(run);
  return run;
}

export function saveRun(run) {
  const file = path.join(runDir(run.id), 'run.json');
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(run, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

/** @returns {Run} */
export function loadRun(id) {
  let text;
  try {
    text = fs.readFileSync(path.join(runDir(id), 'run.json'), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`No run found with id ${id}`);
    throw e;
  }
  return JSON.parse(text);
}

/** Newest first; unreadable runs are skipped. @returns {Run[]} */
export function listRuns() {
  let names;
  try { names = fs.readdirSync(runsDir()); } catch { return []; }
  return names.filter((n) => ID.test(n)).sort().reverse().flatMap((id) => {
    try { return [loadRun(id)]; } catch { return []; }
  });
}
