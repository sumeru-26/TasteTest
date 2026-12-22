import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/tastetest.js', import.meta.url));

test('view returns at once, is reused, and stop closes it', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tastetest-bg-'));
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, [bin, ...args], {
      encoding: 'utf8', timeout: 20_000, env: { ...process.env, TASTETEST_HOME: home },
    });
    assert.equal(r.status, 0, r.stderr || String(r.error));
    return r.stdout;
  };
  const view = () => cli('view', '--no-open', '--port', '0').match(/Results: (\S+)/)![1]!;
  t.after(() => {
    cli('stop');
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  assert.match(cli('stop'), /not running/);
  const url = view();
  assert.equal((await fetch(new URL('/api/runs', url))).status, 200);
  assert.equal(view(), url);
  assert.match(cli('stop'), /Stopped/);
  await assert.rejects(fetch(url));

  // A state file left by a crash must not block a new start.
  fs.writeFileSync(path.join(home, 'server.json'), JSON.stringify({ pid: 999999, port: 1, url: 'http://127.0.0.1:1/', token: 'x' }));
  assert.equal((await fetch(view())).status, 200);
});
