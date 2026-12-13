import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as upstream from 'cross-spawn';
import $, { spawn } from 'command-stream';
import * as compatibility from 'command-stream/cross-spawn';

const require = createRequire(import.meta.url);

test('shares the callable spawn adapter across ESM and CommonJS', () => {
  const commonJsSpawn = require('command-stream/cross-spawn');
  assert.equal($.spawn, spawn);
  assert.equal(compatibility.default, spawn);
  assert.equal(compatibility.spawn, spawn);
  assert.equal(require('command-stream').spawn, spawn);
  assert.equal(commonJsSpawn, spawn);
  assert.equal(commonJsSpawn.spawn, spawn);
  assert.equal(typeof compatibility.spawnSync, 'function');
  assert.equal(compatibility.spawnSync, upstream.spawnSync);
  assert.equal(compatibility.sync, compatibility.spawnSync);
  assert.equal(commonJsSpawn.spawnSync, compatibility.spawnSync);
  assert.equal(spawn.sync, compatibility.spawnSync);
});

test('spawn exports the same ChildProcess API from named and default entries', async () => {
  const child = spawn(process.execPath, [
    '-e',
    'process.stdout.write(process.argv[1])',
    'a b;$(x)',
  ]);
  assert.equal(typeof child.pid, 'number');
  assert.equal(typeof child.kill, 'function');
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk));
  const [code, signal] = await once(child, 'close');
  assert.deepEqual([code, signal], [0, null]);
  assert.equal(Buffer.concat(chunks).toString(), 'a b;$(x)');
});

test('spawn accepts cwd, env, and piped stdin without losing streaming output', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'command-stream-spawn-'));
  try {
    const script =
      'process.stdin.on("data", chunk => process.stdout.write(process.cwd() + ":" + process.env.SPAWN_TEST + ":" + chunk))';
    const child = $.spawn(process.execPath, ['-e', script], {
      cwd,
      env: { ...process.env, SPAWN_TEST: 'value' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stdin.end('input');
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    const output = Buffer.concat(chunks).toString();
    assert.ok(output.endsWith(':value:input'));
    const reportedCwd = output.slice(0, -':value:input'.length);
    assert.equal(realpathSync(reportedCwd), realpathSync(cwd));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('spawn preserves native failure and synchronous result semantics', async () => {
  const nonzero = $.spawn.sync(process.execPath, ['-e', 'process.exit(7)']);
  assert.equal(nonzero.status, 7);
  assert.equal(nonzero.error, undefined);
  assert.ok(Buffer.isBuffer(nonzero.stdout));

  const missing = $.spawn.sync('command-stream-command-does-not-exist');
  assert.equal(missing.status, null);
  assert.equal(missing.error?.code, 'ENOENT');

  const child = $.spawn('command-stream-command-does-not-exist');
  const [error] = await once(child, 'error');
  assert.equal(error.code, 'ENOENT');
});

test(
  'resolves a Windows .cmd shim through PATH for async and sync spawning',
  { skip: process.platform !== 'win32', timeout: 10000 },
  async () => {
    const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
    const pathKey = Object.keys(process.env).find((key) => /^path$/i.test(key));
    const env = {
      ...process.env,
      [pathKey ?? 'Path']: [fixtures, process.env[pathKey] ?? ''].join(
        delimiter
      ),
    };
    const args = ['--install-extension', 'publisher extension'];
    const expected = 'ARG[--install-extension]\nARG[publisher extension]\n';

    const child = spawn('argprint', args, { env });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    const [code, signal] = await once(child, 'close');
    assert.deepEqual([code, signal], [0, null]);
    assert.equal(
      Buffer.concat(chunks).toString().replaceAll('\r\n', '\n'),
      expected
    );

    const result = spawn.sync('argprint', args, { env, encoding: 'utf8' });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.replaceAll('\r\n', '\n'), expected);
  }
);
