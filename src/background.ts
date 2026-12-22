import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { homeDir, isErrno } from './store.ts';

export interface ServerState {
  pid: number;
  port: number;
  url: string;
  token: string;
}

const stateFile = () => path.join(homeDir(), 'server.json');

export function readState(): ServerState | null {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as ServerState;
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return null;
    throw e;
  }
}

export function writeState(state: ServerState): void {
  const tmp = `${stateFile()}.${state.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, stateFile());
}

async function isAlive(state: ServerState): Promise<boolean> {
  try {
    process.kill(state.pid, 0);
    const res = await fetch(new URL('/api/runs', state.url), { signal: AbortSignal.timeout(2000) });
    await res.arrayBuffer();
    return res.ok;
  } catch {
    return false;
  }
}

async function runningServer(): Promise<ServerState | null> {
  let state: ServerState | null = null;
  try { state = readState(); } catch { /* damaged file: treat as not running */ }
  return state && (await isAlive(state)) ? state : null;
}

/** Starts the results server in the background, or reuses the one already running. */
export async function ensureServer(port: number): Promise<ServerState> {
  const running = await runningServer();
  if (running) return running;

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
  let failure: string | null = null;
  child.on('error', (err) => { failure = err.message; });
  child.on('exit', (code) => { failure ??= `it exited with code ${code}`; });
  child.unref();

  for (let waited = 0; waited < 15_000 && !failure; waited += 100) {
    await sleep(100);
    try {
      const state = readState();
      if (state?.token === token) return state;
    } catch { /* being written */ }
  }
  child.kill();
  throw new Error(`Could not start the results server: ${failure ?? 'timed out'}. Details: ${logFile}`);
}

/** Resolves to whether a server was running. */
export async function stopServer(): Promise<boolean> {
  const running = await runningServer();
  fs.rmSync(stateFile(), { force: true });
  if (!running) return false;
  for (let waited = 0; waited < 5000; waited += 100) {
    await sleep(100);
    if (!(await isAlive(running))) return true;
  }
  throw new Error(`The results server (process ${running.pid}) is still running on port ${running.port}`);
}
