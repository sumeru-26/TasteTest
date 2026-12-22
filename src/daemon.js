// Background process behind "tastetest view". It lives as long as its state file:
// "tastetest stop" deletes the file, so no process is ever killed by a stale pid.
import { startServer } from './server.js';
import { readState, writeState } from './background.js';

const [port, token] = process.argv.slice(2);
const server = await startServer({ port: Number(port) });
writeState({ pid: process.pid, port: server.port, url: server.url, token });

const timer = setInterval(async () => {
  let state;
  try { state = readState(); } catch { return; } // briefly locked or unreadable: check again
  if (state?.token === token) return;
  clearInterval(timer);
  await server.close();
  process.exit(0);
}, 250);
