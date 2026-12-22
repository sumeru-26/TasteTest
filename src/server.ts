// Local comparison site. The app and every generated site get their own
// 127.0.0.1 server, so generated (untrusted) pages are a different origin from
// the app and root-absolute URLs such as /style.css resolve inside their site.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Position, RevealedSideView, RunSummary, RunView, SideView } from './api.ts';
import { isErrno, listRuns, loadRun, messageOf, saveRun, workspaceDir, type Key, type Run } from './store.ts';

type Request = http.IncomingMessage;
type Response = http.ServerResponse;
type Handler = (req: Request, res: Response) => Promise<void>;
type ErrorHandler = (res: Response, status: number, message: string) => void;
type SiteUrl = (run: Run, key: Key) => Promise<string | null>;

const HOST = '127.0.0.1';
const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
// The page's script is built from src/web, everything else in public/ is served as it is.
const SCRIPTS = fileURLToPath(new URL('../dist/web/', import.meta.url));
const MAX_BODY = 10_000;
const POSITIONS: readonly Position[] = ['left', 'right'];

const MIME: Record<string, string | undefined> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8',
  webmanifest: 'application/manifest+json; charset=utf-8',
  txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
  xml: 'application/xml; charset=utf-8', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
  wasm: 'application/wasm', pdf: 'application/pdf',
};

const APP_HEADERS = {
  'Content-Security-Policy':
    `default-src 'self'; img-src 'self' data:; frame-src http://${HOST}:*; ` +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

// ---------- static files ----------

const pathOf = (url: string) => url.split(/[?#]/, 1)[0]!;

/** Decoded path segments. Throws 400/404 for anything that is not a plain name. */
function pathSegments(url: string): string[] {
  const segments = pathOf(url).split('/').filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch { throw new HttpError(400, 'Bad request'); }
  });
  // ':' covers drive letters and NTFS streams (index.html::$DATA).
  if (segments.some((s) => s.startsWith('.') || /[\\/:\0]/.test(s))) throw new HttpError(404, 'Not found');
  return segments;
}

/** True when `target` is `root` or below it with no dot-segment in between. */
function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!path.isAbsolute(rel) && !rel.split(path.sep).some((s) => s.startsWith('.')));
}

/** `root` must already be a real path. */
async function serveStatic(root: string, req: Request, res: Response, url = req.url ?? '/'): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  const segments = pathSegments(url);
  const locate = async (...parts: string[]) => {
    try {
      // The native realpath also expands Windows short names (CLAUDE~1).
      const file = await fs.promises.realpath(path.join(root, ...parts));
      if (isInside(root, file)) return { file, stat: await fs.promises.stat(file) };
    } catch { /* missing or unreadable */ }
    throw new HttpError(404, 'Not found');
  };

  let { file, stat } = await locate(...segments);
  if (stat.isDirectory()) {
    if (segments.length && !pathOf(url).endsWith('/')) {
      res.writeHead(302, { Location: `/${segments.map(encodeURIComponent).join('/')}/` }).end();
      return;
    }
    ({ file, stat } = await locate(...segments, 'index.html'));
  }
  if (!stat.isFile()) throw new HttpError(404, 'Not found');

  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') res.end();
  else pipeline(fs.createReadStream(file), res, () => {});
}

// ---------- http plumbing ----------

/** Rejecting foreign Host values stops DNS rebinding. */
function checkHost(req: Request): void {
  const port = req.socket.localPort;
  const host = req.headers.host;
  if (host !== `${HOST}:${port}` && host !== `localhost:${port}`) throw new HttpError(403, 'Forbidden host');
}

function sendJson(res: Response, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function createServer(handler: Handler, onError: ErrorHandler): http.Server {
  return http.createServer(async (req, res) => {
    try {
      checkHost(req);
      await handler(req, res);
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      const known = e instanceof HttpError;
      onError(res, known ? e.status : 500, known ? e.message : 'Something went wrong in the tastetest server');
    }
  });
}

function sendText(res: Response, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(message);
}

function listen(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function shutdown(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function readJson(req: Request): Promise<unknown> {
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'Send application/json');
  }
  let text = '';
  for await (const chunk of req.setEncoding('utf8')) {
    text += chunk;
    if (text.length > MAX_BODY) throw new HttpError(413, 'Request too large');
  }
  try { return text ? JSON.parse(text) : {}; } catch { throw new HttpError(400, 'Invalid JSON'); }
}

// ---------- what the browser may know about a run ----------

const isHidden = (run: Run) => run.blind && !run.revealed;

/** An error may name a skill or the workspace (…/a), so when in doubt drop it. */
function blindError(run: Run, error: string | null): string | null {
  if (!error) return null;
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const names = Object.values(run.variants)
    .flatMap((v) => [...v.skills.flatMap((s) => [s.name, path.basename(s.source)]), ...v.usedSkills])
    .flatMap((name) => [name, name.split(':').at(-1)!])
    .map(squash).filter(Boolean);
  const text = squash(error);
  const identifies = names.some((n) => text.includes(n))
    || /skill|plugin|baseline|\.claude|[\\/]|\b(variant|side|workspace|version|option)\s*['"]?[ab]\b|\b[ab]\.jsonl/i.test(error);
  return identifies ? 'The build failed. The full reason appears after the reveal.' : error;
}

/** Fields are listed one by one so that new ones stay out of blind responses. */
async function describeRun(run: Run, siteUrl: SiteUrl): Promise<RunView> {
  const hidden = isHidden(run);
  const sides: SideView[] = [];
  // One at a time in display order, so port numbers cannot hint at a or b.
  for (const [i, key] of run.order.entries()) {
    const { status, error } = run.variants[key];
    sides.push({
      position: POSITIONS[i]!,
      status,
      error: hidden ? blindError(run, error) : error,
      url: await siteUrl(run, key),
    });
  }
  const { id, createdAt, prompt, blind } = run;
  if (hidden) return { id, createdAt, prompt, blind, revealed: false, vote: null, sides };

  const revealed = sides.map((side, i): RevealedSideView => {
    const { key, skills, usedSkills, model, costUsd, durationMs, turns, outputTokens } = run.variants[run.order[i]!];
    return { ...side, key, skills: skills.map((s) => s.name), usedSkills, model, costUsd, durationMs, turns, outputTokens };
  });
  return { id, createdAt, prompt, blind, revealed: true, vote: run.vote, sides: revealed };
}

function summarizeRun(run: Run): RunSummary {
  const vote = isHidden(run) ? null : run.vote;
  return {
    id: run.id, createdAt: run.createdAt, prompt: run.prompt, vote,
    // Skill names of the side that won, for the list of past runs.
    winner: vote === 'a' || vote === 'b' ? run.variants[vote].skills.map((s) => s.name) : null,
  };
}

function findRun(id: string): Run {
  try { return loadRun(id); } catch (e) {
    if (/^(No run found|Invalid run id)/.test(messageOf(e))) throw new HttpError(404, 'There is no run with this id');
    throw e;
  }
}

// Load, check and save happen without awaiting, so requests cannot interleave.
const isChoice = (value: unknown): value is Position | 'tie' => value === 'tie' || POSITIONS.includes(value as Position);

function vote(id: string, choice: unknown): Run {
  if (!isChoice(choice)) {
    throw new HttpError(400, "choice must be 'left', 'right' or 'tie'");
  }
  const run = findRun(id);
  if (run.blind && run.revealed) throw new HttpError(409, 'This run is already revealed, so its vote is final');
  // The builder still owns run.json and would overwrite the vote.
  if (Object.values(run.variants).some((v) => v.status === 'pending' || v.status === 'running')) {
    throw new HttpError(409, 'Wait until both sites are finished before voting');
  }
  run.vote = choice === 'tie' ? 'tie' : run.order[POSITIONS.indexOf(choice)]!;
  run.revealed = true;
  saveRun(run);
  return run;
}

function reveal(id: string): Run {
  const run = findRun(id);
  if (!run.revealed) {
    run.revealed = true;
    saveRun(run);
  }
  return run;
}

// ---------- server ----------

interface Site {
  server: http.Server;
  port: number;
}

export interface ResultsServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startServer({ port = 4321 }: { port?: number } = {}): Promise<ResultsServer> {
  const publicRoot = await fs.promises.realpath(PUBLIC);
  const scriptRoot = await fs.promises.realpath(SCRIPTS);
  const sites = new Map<string, Promise<Site>>(); // by real root directory
  let closed = false;

  function startSite(root: string): Promise<Site> {
    let started = sites.get(root);
    if (!started) {
      const server = createServer((req, res) => serveStatic(root, req, res), sendText);
      started = listen(server, 0).then((sitePort) => ({ server, port: sitePort }));
      started.catch(() => sites.delete(root));
      sites.set(root, started);
    }
    return started;
  }

  /** URL of a finished variant's site, or null when there is nothing to show. */
  async function siteUrl(run: Run, key: Key): Promise<string | null> {
    const { status, entry } = run.variants[key];
    if (!entry || (status !== 'done' && status !== 'failed') || closed) return null;
    let file: string;
    try {
      const workspace = await fs.promises.realpath(workspaceDir(run.id, key));
      file = await fs.promises.realpath(path.join(workspace, entry));
      if (!isInside(workspace, file) || !(await fs.promises.stat(file)).isFile()) return null;
    } catch { return null; }
    const site = await startSite(path.dirname(file));
    const name = path.basename(file);
    return `http://${HOST}:${site.port}/${name === 'index.html' ? '' : encodeURIComponent(name)}`;
  }

  async function handleApi(req: Request, res: Response, segments: string[]): Promise<void> {
    const [, collection, id, action, ...rest] = segments;
    if (collection !== 'runs' || rest.length) throw new HttpError(404, 'Not found');

    if (id === undefined || action === undefined) {
      if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
      sendJson(res, 200, id === undefined ? listRuns().map(summarizeRun) : await describeRun(findRun(id), siteUrl));
      return;
    }
    if (action !== 'vote' && action !== 'reveal') throw new HttpError(404, 'Not found');
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    // Generated sites run on this machine too; they must not be able to vote.
    if (req.headers.origin !== `http://${req.headers.host}`) throw new HttpError(403, 'Forbidden origin');
    const body = await readJson(req) as { choice?: unknown } | null;
    const run = action === 'vote' ? vote(id, body?.choice) : reveal(id);
    sendJson(res, 200, await describeRun(run, siteUrl));
  }

  const app = createServer(async (req, res) => {
    for (const [name, value] of Object.entries(APP_HEADERS)) res.setHeader(name, value);
    const segments = pathSegments(req.url ?? '/');
    if (segments[0] === 'api') return handleApi(req, res, segments);
    if (segments[0] === 'runs' && segments.length === 2) return serveStatic(publicRoot, req, res, '/');
    return serveStatic(segments[0] === 'app.js' ? scriptRoot : publicRoot, req, res);
  }, (res, status, message) => sendJson(res, status, { error: message }));

  let actualPort: number;
  for (let attempt = 0; ; attempt++) {
    try {
      actualPort = await listen(app, port === 0 ? 0 : port + attempt);
      break;
    } catch (e) {
      // Windows reports ports in reserved ranges as EACCES.
      const busy = isErrno(e, 'EADDRINUSE', 'EACCES');
      if (!busy || port === 0 || attempt >= 20 || port + attempt >= 65535) throw e;
    }
  }

  return {
    url: `http://${HOST}:${actualPort}`,
    port: actualPort,
    async close() {
      if (closed) return;
      closed = true;
      await shutdown(app);
      const started = await Promise.allSettled(sites.values());
      await Promise.all(started.map((s) => (s.status === 'fulfilled' ? shutdown(s.value.server) : undefined)));
    },
  };
}
