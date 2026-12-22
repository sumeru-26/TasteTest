import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { RevealedSideView, RunSummary, RunView } from '../src/api.ts';
import { createRun, saveRun, loadRun, workspaceDir, KEYS, type Key, type Run } from '../src/store.ts';
import { startServer, type ResultsServer } from '../src/server.ts';

const previousHome = process.env.TASTETEST_HOME;
let home: string;
let server: ResultsServer;
const ORDERS: Key[][] = [['a', 'b'], ['b', 'a']];

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tastetest-server-'));
  process.env.TASTETEST_HOME = home;
  server = await startServer({ port: 0 });
});
after(async () => {
  await server.close();
  fs.rmSync(home, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.TASTETEST_HOME;
  else process.env.TASTETEST_HOME = previousHome;
});
beforeEach(() => fs.rmSync(path.join(home, 'runs'), { recursive: true, force: true }));

interface Fixture {
  blind?: boolean;
  order?: Key[];
  entry?: string;
  edit?: (run: Run) => void;
}
function fixture({ blind = true, order = ['a', 'b'], entry = 'index.html', edit }: Fixture = {}) {
  const run = createRun({
    prompt: 'a bakery page', blind, skillsB: [],
    skillsA: [{ name: 'secret-skill', source: path.join(home, 'secret-skill') }],
  });
  run.order = order;
  for (const key of KEYS) {
    const file = path.join(workspaceDir(run.id, key), entry);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `site ${key}`);
    Object.assign(run.variants[key], {
      status: 'done', entry, model: 'model-xyz', costUsd: 0.4321, durationMs: 98765, turns: 17, outputTokens: 54321,
    });
  }
  run.variants.a.usedSkills = ['secret-skill'];
  edit?.(run);
  saveRun(run);
  return run;
}

/** Raw request: fetch would normalise paths and refuse to set Host. */
interface RawRequest {
  path?: string;
  method?: string;
  headers?: http.OutgoingHttpHeaders;
  body?: string;
}
interface RawResponse {
  status: number | undefined;
  headers: http.IncomingHttpHeaders;
  text: string;
}
function raw(base: string, { path: p = '/', method = 'GET', headers = {}, body }: RawRequest = {}): Promise<RawResponse> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: p, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (c) => { text += c; }).on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject).end(body);
  });
}
const post = (id: string, action: string, body: object | null = {}, headers: http.OutgoingHttpHeaders = {}) => raw(server.url, {
  path: `/api/runs/${id}/${action}`, method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', origin: server.url, ...headers },
});
const getRun = async (id: string) => await (await fetch(`${server.url}/api/runs/${id}`)).json() as RunView;
const siteOf = async (id: string) => (await getRun(id)).sides[0]!.url!;

test('blind responses carry nothing that identifies a side', async () => {
  for (const order of ORDERS) {
    const run = fixture({ order });
    const data = await getRun(run.id);
    assert.deepEqual(Object.keys(data).sort(), ['blind', 'createdAt', 'id', 'prompt', 'revealed', 'sides', 'vote']);
    for (const side of data.sides) assert.deepEqual(Object.keys(side).sort(), ['error', 'position', 'status', 'url']);
    assert.deepEqual(data.sides.map((s) => s.position), ['left', 'right']);
    const text = JSON.stringify(data.sides); // ids and dates contain arbitrary digits
    for (const leak of ['secret', 'model-xyz', '4321', '98765', 'order', 'skill']) {
      // Random ports could contain these digits.
      assert.ok(!text.replace(/127\.0\.0\.1:\d+/g, '').includes(leak), leak);
    }
    for (const side of data.sides) assert.match(side.url!, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    // The display order is honoured by what each URL serves.
    const bodies = await Promise.all(data.sides.map(async (s) => (await fetch(s.url!)).text()));
    assert.deepEqual(bodies, order.map((k) => `site ${k}`));
  }
  const all = await (await fetch(`${server.url}/api/runs`)).json() as RunSummary[];
  assert.ok(all.every((r) => r.vote === null && r.winner === null));
});

test('blind errors are scrubbed only when they identify a side', async () => {
  const cases = {
    'Skill Secret Skill was not found': false,
    'ENOENT C:\\runs\\x\\a': false,
    'The variant b process exited': false,
    'Timed out after 15 minutes': true,
  };
  for (const [error, kept] of Object.entries(cases)) {
    const run = fixture({ edit: (r) => Object.assign(r.variants.b, { status: 'failed', error, entry: null }) });
    const side = (await getRun(run.id)).sides[1]!;
    assert.equal(side.status, 'failed');
    assert.equal(side.url, null);
    assert.equal(side.error === error, kept, error);
    await post(run.id, 'reveal');
    assert.equal((await getRun(run.id)).sides[1]!.error, error);
  }
});

test('votes map to the right variant in both orders, then reveal', async () => {
  const expected: [Key[], string, string][] = [
    [['a', 'b'], 'left', 'a'], [['a', 'b'], 'right', 'b'],
    [['b', 'a'], 'left', 'b'], [['b', 'a'], 'right', 'a'],
    [['b', 'a'], 'tie', 'tie'],
  ];
  for (const [order, choice, stored] of expected) {
    const run = fixture({ order });
    const res = await post(run.id, 'vote', { choice });
    assert.equal(res.status, 200);
    const data = JSON.parse(res.text) as RunView & { sides: RevealedSideView[] };
    assert.equal(data.vote, stored);
    assert.equal(data.revealed, true);
    assert.deepEqual(data.sides.map((s) => s.key), order);
    assert.deepEqual(data.sides[order.indexOf('a')]!.skills, ['secret-skill']);
    assert.equal(loadRun(run.id).vote, stored);
    assert.equal((await post(run.id, 'vote', { choice })).status, 409);
  }
});

test('reveal keeps the vote empty and closes a blind run to voting', async () => {
  const run = fixture();
  assert.equal((await post(run.id, 'reveal')).status, 200);
  assert.deepEqual([loadRun(run.id).revealed, loadRun(run.id).vote], [true, null]);
  assert.equal((await post(run.id, 'reveal')).status, 200);
  assert.equal((await post(run.id, 'vote', { choice: 'left' })).status, 409);
});

test('non-blind runs can be voted on again', async () => {
  const run = fixture({ blind: false });
  assert.equal(((await getRun(run.id)).sides[0] as RevealedSideView).key, 'a');
  assert.equal((await post(run.id, 'vote', { choice: 'left' })).status, 200);
  assert.equal((await post(run.id, 'vote', { choice: 'right' })).status, 200);
  assert.equal(loadRun(run.id).vote, 'b');
});

test('bad votes are rejected and change nothing', async () => {
  const run = fixture();
  for (const body of [{}, null, { choice: 'a' }, { choice: ['left'] }]) {
    assert.equal((await post(run.id, 'vote', body)).status, 400);
  }
  assert.equal((await post('nope', 'vote', { choice: 'left' })).status, 404);
  assert.equal(loadRun(run.id).revealed, false);
  const running = fixture({ edit: (r) => { r.variants.b.status = 'running'; } });
  assert.equal((await post(running.id, 'vote', { choice: 'left' })).status, 409);
});

test('POST needs a same-origin Origin and JSON; every request needs a local Host', async () => {
  const run = fixture();
  const site = new URL(await siteOf(run.id)).origin;
  const vote = { choice: 'left' };
  const { port } = server;
  for (const origin of [site, 'null', 'http://evil.example', `http://localhost:${port}`]) {
    assert.equal((await post(run.id, 'vote', vote, { origin })).status, 403, origin);
  }
  const noOrigin = await raw(server.url, {
    path: `/api/runs/${run.id}/vote`, method: 'POST', body: JSON.stringify(vote), headers: { 'content-type': 'application/json' },
  });
  assert.equal(noOrigin.status, 403);
  assert.equal((await post(run.id, 'vote', vote, { 'content-type': 'text/plain' })).status, 415);
  for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1:${port + 1}`]) {
    assert.equal((await raw(server.url, { path: '/api/runs', headers: { host } })).status, 403, host);
    assert.equal((await post(run.id, 'vote', vote, { host, origin: `http://${host}` })).status, 403, host);
  }
  assert.equal(loadRun(run.id).revealed, false);
  const local = `localhost:${port}`;
  assert.equal((await post(run.id, 'vote', vote, { host: local, origin: `http://${local}` })).status, 200);
});

test('sites serve root-absolute paths, directories and MIME types from the entry folder', async () => {
  const run = fixture({ entry: 'dist/index.html' });
  const dist = path.join(workspaceDir(run.id, 'a'), 'dist');
  fs.writeFileSync(path.join(dist, 'style.css'), 'body{}');
  fs.writeFileSync(path.join(dist, 'my font.woff2'), 'x');
  fs.mkdirSync(path.join(dist, 'about'));
  fs.writeFileSync(path.join(dist, 'about', 'index.html'), 'about');
  fs.writeFileSync(path.join(workspaceDir(run.id, 'a'), 'outside.txt'), 'outside');
  const url = await siteOf(run.id);
  assert.match((await raw(url, { path: '/style.css?v=1' })).headers['content-type']!, /^text\/css/);
  assert.equal((await raw(url, { path: '/my%20font.woff2' })).headers['content-type'], 'font/woff2');
  assert.equal((await raw(url, { path: '/about/' })).text, 'about');
  assert.equal((await raw(url, { path: '//about' })).headers.location, '/about/');
  assert.equal((await raw(url, { path: '/outside.txt' })).status, 404);
  assert.equal((await raw(url, { path: '/', method: 'POST' })).status, 405);

  const named = fixture({ entry: 'my page.html' });
  const page = await siteOf(named.id);
  assert.equal(await (await fetch(page)).text(), 'site a');
});

test('sites block traversal, dot-segments, symlink escapes and malformed escapes', async () => {
  const run = fixture();
  const root = workspaceDir(run.id, 'a');
  fs.mkdirSync(path.join(root, '.claude', 'skills'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'skills', 'x.txt'), 'secret');
  fs.writeFileSync(path.join(root, '.env'), 'secret');
  // Junctions need no privileges on Windows; the type is ignored elsewhere.
  fs.symlinkSync(path.join(root, '..'), path.join(root, 'up'), 'junction');
  fs.symlinkSync(path.join(root, '.claude'), path.join(root, 'cfg'), 'junction');
  const url = await siteOf(run.id);
  for (const p of [
    '/../run.json', '/%2e%2e/run.json', '/..%2frun.json', '/..%5crun.json', '/x/../../run.json',
    '/.env', '/%2eenv', '/.claude/skills/x.txt', '/%2Eclaude/', '/cfg/skills/x.txt', '/CLAUDE~1/skills/x.txt',
    '/up/run.json', '/up/a.jsonl', '/index.html::$DATA', '/C:/Windows/win.ini', '/a%00b', '/missing.html',
  ]) {
    const res = await raw(url, { path: p });
    assert.equal(res.status, 404, p);
    assert.ok(!res.text.includes('secret'), p);
  }
  assert.equal((await raw(url, { path: '/%E0%A4%A' })).status, 400);
  assert.equal((await raw(server.url, { path: '/%' })).status, 400);
  assert.equal((await raw(server.url, { path: '/../package.json' })).status, 404);
  assert.equal((await raw(url)).status, 200);
});

test('an entry outside the workspace is never served', async () => {
  for (const entry of ['../run.json', '../b/index.html', '.claude/index.html', 'gone.html']) {
    const run = fixture({ edit: (r) => { r.variants.a.entry = entry; } });
    assert.equal((await getRun(run.id)).sides[0]!.url, null, entry);
  }
});

test('the app is served at / and /runs/:id; unknown runs are 404', async () => {
  for (const p of ['/', '/runs/whatever']) {
    const res = await fetch(server.url + p);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type')!, /^text\/html/);
    assert.match(await res.text(), /src="\/app\.js"/);
  }
  const script = await fetch(`${server.url}/app.js`);
  assert.match(script.headers.get('content-type')!, /^text\/javascript/);
  assert.doesNotMatch(await script.text(), /import /);
  assert.equal((await fetch(`${server.url}/api/runs/nope`)).status, 404);
  assert.equal((await fetch(`${server.url}/api/runs/NOT_VALID`)).status, 404);
});

test('a busy port moves on to the next; close() ends keep-alive connections everywhere', async () => {
  const run = fixture();
  const second = await startServer({ port: server.port });
  assert.notEqual(second.port, server.port);
  const view = await (await fetch(`${second.url}/api/runs/${run.id}`)).json() as RunView;
  const [left, right] = view.sides.map((s) => s.url!) as [string, string];
  const sockets = await Promise.all([second.url, left].map((u) => new Promise<net.Socket>((resolve) => {
    const { host, port } = new URL(u);
    const socket = net.connect(Number(port), '127.0.0.1', () => socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`));
    socket.on('error', () => {}).once('data', () => resolve(socket));
  })));
  const ended = sockets.map((s) => new Promise((resolve) => { s.on('close', resolve); s.resume(); }));
  await second.close();
  await Promise.all(ended);
  for (const u of [second.url, left, right]) await assert.rejects(fetch(u));
});
