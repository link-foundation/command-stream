// Node-specific process regressions run in the Node 20/22/24 CI matrix.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, test } from 'node:test';
import { Readable, Writable } from 'node:stream';

import {
  $,
  enableVirtualCommands,
  exec,
  ProcessRunner,
  register,
  resetGlobalState,
  set,
  unregister,
} from '../src/$.mjs';

const processOptions = {
  capture: true,
  mirror: false,
  stdin: 'ignore',
};

function missingExecutable() {
  return join(
    tmpdir(),
    `command-stream-node-missing-${process.pid}-${Date.now()}${process.platform === 'win32' ? '.exe' : ''}`
  );
}

afterEach(() => resetGlobalState());

for (const [name, createRunner] of [
  ['template command', (options) => $(options)`sleep 5`],
  [
    'shell file/args runner',
    (options) =>
      new ProcessRunner({ mode: 'shell', file: 'sleep', args: ['5'] }, options),
  ],
]) {
  test(
    `an already-aborted ${name} stream ends with its exit code in Node.js`,
    { timeout: 2000 },
    async () => {
      const runner = createRunner({
        ...processOptions,
        signal: AbortSignal.abort(),
      });
      const chunks = [];
      for await (const chunk of runner.stream()) {
        chunks.push(chunk);
      }
      const result = await runner;

      assert.equal(result.code, 143);
      assert.deepEqual(chunks, [
        { type: 'exit', code: result.code, signal: 'SIGTERM' },
      ]);
      assert.equal(result.signal, 'SIGTERM');
      assert.equal(runner.finished, true);
      assert.equal(runner._child, null);
    }
  );
}

test('explicit stdin is written exactly once in Node.js', async () => {
  const input = 'first line\nsecond line\n';
  const result = await exec(
    process.execPath,
    ['-e', 'process.stdin.pipe(process.stdout)'],
    { ...processOptions, stdin: input }
  );

  assert.equal(result.code, 0);
  assert.ok(result.stdout instanceof Readable);
  assert.ok(result.stderr instanceof Readable);
  assert.ok(result.stdin instanceof Writable);
  assert.equal(result.stdout.toString(), input);
  assert.equal(result.stdin.toString(), input);
});

test('an unavailable exact executable returns an async result in Node.js', async () => {
  const result = await exec(missingExecutable(), [], processOptions);

  assert.equal(result.code, 127);
  assert.equal(result.exitCode, 127);
  assert.notEqual(result.stderr, '');
});

test('an unavailable exact executable returns a sync result in Node.js', () => {
  const result = new ProcessRunner(
    { mode: 'exec', file: missingExecutable(), args: [] },
    processOptions
  ).sync();

  assert.equal(result.code, 127);
  assert.equal(result.exitCode, 127);
  assert.notEqual(result.stderr, '');
});

test('an in-flight launch keeps its captured errexit setting', async () => {
  const completion = exec(missingExecutable(), [], processOptions);
  set('e');

  const result = await completion;
  assert.equal(result.code, 127);
});

// Node runs pipelines through the non-streaming path, where the `stdin` option
// used to overwrite the input piped from the previous stage (issue #14).
test('a stdio mode keyword never becomes virtual command input in Node.js', async () => {
  // A dedicated command reports exactly what it was handed, so the assertion
  // cannot fall through to a real binary blocking on inherited stdin.
  enableVirtualCommands();
  register('stdin-probe', async ({ stdin }) => ({
    code: 0,
    stdout: JSON.stringify(stdin),
    stderr: '',
  }));
  try {
    const result = await $({ mirror: false, stdin: 'inherit' })`stdin-probe`;

    assert.equal(result.code, 0);
    assert.equal(result.stdout.toString(), '""');
  } finally {
    unregister('stdin-probe');
  }
});

test('piped input reaches a virtual command in Node.js', async () => {
  enableVirtualCommands();
  const result = await $({ mirror: false })`echo hello | cat`;

  assert.equal(result.code, 0);
  assert.equal(result.stdout.toString(), 'hello\n');
});

test('piped input wins over the pipeline stdin option in Node.js', async () => {
  enableVirtualCommands();
  const result = await $({
    mirror: false,
    stdin: 'from option\n',
  })`echo piped | cat`;

  assert.equal(result.code, 0);
  assert.equal(result.stdout.toString(), 'piped\n');
});

for (const scenario of ['cancel', 'closed-input']) {
  test(
    `inherited TTY stdin handles ${scenario} in Node.js (#272)`,
    { skip: process.platform !== 'linux', timeout: 12000 },
    async () => {
      const terminal = spawn(
        'script',
        ['-qec', `"$NODE" inherited-tty.mjs ${scenario}`, '/dev/null'],
        {
          cwd: fileURLToPath(new URL('./fixtures/', import.meta.url)),
          env: { ...process.env, NODE: process.execPath },
        }
      );
      let output = '';
      let sent = false;
      terminal.stdout.on('data', (chunk) => {
        output += chunk;
        if (!sent && output.includes('send input')) {
          sent = true;
          terminal.stdin.write('x');
        }
      });
      terminal.stderr.on('data', (chunk) => {
        output += chunk;
      });
      const code = await new Promise((resolve, reject) => {
        terminal.once('error', reject);
        terminal.once('close', resolve);
      });
      assert.equal(code, 0, output);
      assert.match(output, /verified/);
    }
  );
}
