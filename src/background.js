import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { homeDir } from './store.js';

const stateFile = () => path.join(homeDir(), 'server.json');

/** @returns {{pid: number, port: number, url: string, token: string} | null} */
export function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

export function writeState(state) {
  const tmp = `${stateFile()}.${state.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, stateFile());
}

async function isAlive(state) {
  try {
    process.kill(state.pid, 0);
    const res = await fetch(new URL('/api/runs', state.url), { signal: AbortSignal.timeout(2000) });
    await res.arrayBuffer();
    return res.ok;
  } catch {
    return false;
  }
}

async function runningServer() {
  let state = null;
  try { state = readState(); } catch { /* damaged file: treat as not running */ }
  return state && (await isAlive(state)) ? state : null;
}

/** Starts the results server in the background, or reuses the one already running. */
export async function ensureServer(port) {
  const running = await runningServer();
  if (running) return { ...running, reused: true };

  const home = path.resolve(homeDir());
  fs.mkdirSync(home, { recursive: true });
  const token = crypto.randomUUID();
  const logFile = path.join(home, 'server.log');
  const log = fs.openSync(logFile, 'w');
  // cwd is the home folder so the server never locks the folder the user ran this from.
  const child = spawn(process.execPath, [fileURLToPath(new URL('./daemon.js', import.meta.url)), String(port), token], {
    cwd: home, env: { ...process.env, TASTETEST_HOME: home },
    detached: true, windowsHide: true, stdio: ['ignore', log, log],
  });
  fs.closeSync(log);
  let failure = null;
  child.on('error', (err) => { failure = err.message; });
  child.on('exit', (code) => { failure ??= `it exited with code ${code}`; });
  child.unref();

  for (let waited = 0; waited < 15_000 && !failure; waited += 100) {
    await sleep(100);
    try {
      const state = readState();
      if (state?.token === token) return { ...state, reused: false };
    } catch { /* being written */ }
  }
  child.kill();
  throw new Error(`Could not start the results server: ${failure ?? 'timed out'}. Details: ${logFile}`);
}

/** @returns {Promise<boolean>} whether a server was running */
export async function stopServer() {
  const running = await runningServer();
  fs.rmSync(stateFile(), { force: true });
  if (!running) return false;
  for (let waited = 0; waited < 5000; waited += 100) {
    await sleep(100);
    if (!(await isAlive(running))) return true;
  }
  throw new Error(`The results server (process ${running.pid}) is still running on port ${running.port}`);
}
