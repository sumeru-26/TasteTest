// Background process behind "tastetest view". It lives as long as its state file:
// "tastetest stop" deletes the file, so no process is ever killed by a stale pid.
import { startServer } from './server.ts';
import { readState, writeState, type ServerState } from './background.ts';

const [port, token] = process.argv.slice(2);
if (!port || !token) throw new Error('daemon.js is started by "tastetest view"');
const server = await startServer({ port: Number(port) });
writeState({ pid: process.pid, port: server.port, url: server.url, token });

const timer = setInterval(async () => {
  let state: ServerState | null;
  try { state = readState(); } catch { return; } // briefly locked or unreadable: check again
  if (state?.token === token) return;
  clearInterval(timer);
  await server.close();
  process.exit(0);
}, 250);
