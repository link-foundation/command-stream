// Issue #251: a managed kill() finishes the runner with its cancellation
// result before the child has exited. waitForExit() resolves only once every
// process the runner started has exited, with the real exit status.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import '../src/$.mjs';
import { ProcessRunner } from '../src/process-runner.mjs';

const fixture = fileURLToPath(
  new URL('./fixtures/slow-exit-child.mjs', import.meta.url)
);
const posix = { skip: process.platform === 'win32', timeout: 10000 };
const quiet = { mirror: false, capture: false, stdin: 'ignore' };

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function slowExit(args = [], options = {}) {
  return new ProcessRunner(
    { mode: 'exec', file: process.execPath, args: [fixture, ...args] },
    { ...quiet, killGrace: 1000, ...options }
  );
}

function ready(runner) {
  return new Promise((resolve) => {
    let seen = '';
    runner.on('stdout', (chunk) => {
      seen += chunk.toString();
      if (seen.includes('ready')) {
        resolve();
      }
    });
  });
}

async function withMarker(callback) {
  const directory = await mkdtemp(join(tmpdir(), 'command-stream-251-'));
  try {
    return await callback(join(directory, 'exited'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test(
  'waitForExit reports the real exit after a managed kill',
  posix,
  async () => {
    const runner = slowExit();
    const started = ready(runner);
    runner.start();
    const child = runner.child;
    await started;

    runner.kill('SIGTERM');
    const result = await runner;
    assert.equal(result.code, 143, 'the cancellation result is unchanged');
    assert.equal(child.exitCode, null, 'the child is still handling SIGTERM');

    assert.deepEqual(await runner.waitForExit(), { code: 0, signal: null });
    assert.equal(child.exitCode, 0);
  }
);

test('waitForExit reports SIGKILL escalation', posix, async () => {
  const runner = slowExit(['', 'ignore-term'], { killGrace: 100 });
  const started = ready(runner);
  runner.start();
  await started;

  runner.kill();
  assert.equal((await runner).code, 143);
  assert.deepEqual(await runner.waitForExit(), {
    code: null,
    signal: 'SIGKILL',
  });
});

test(
  'waitForExit waits for a killed child on every platform',
  { timeout: 10000 },
  async () => {
    const runner = slowExit();
    const started = ready(runner);
    runner.start();
    const child = runner.child;
    await started;

    runner.kill();
    await runner;
    const status = await runner.waitForExit();
    assert.ok(
      child.exitCode !== null || child.signalCode !== null,
      'the child has exited'
    );
    assert.deepEqual(status, {
      code: child.exitCode,
      signal: child.signalCode,
    });
  }
);

test(
  'waitForExit starts a runner and reports a normal exit',
  { timeout: 10000 },
  async () => {
    const runner = new ProcessRunner(
      {
        mode: 'exec',
        file: process.execPath,
        args: ['-e', 'process.exit(3)'],
      },
      quiet
    );
    assert.deepEqual(await runner.waitForExit(), { code: 3, signal: null });
    assert.equal(runner.result.code, 3);
    assert.deepEqual(await runner.waitForExit(), { code: 3, signal: null });
  }
);

test(
  'waitForExit keeps a native status when kill follows exit',
  posix,
  async () => {
    const runner = new ProcessRunner(
      { mode: 'exec', file: process.execPath, args: ['-e', 'process.exit(3)'] },
      quiet
    );
    runner.start();
    runner.child.once('exit', () => runner.kill());

    assert.equal((await runner).code, 143);
    assert.deepEqual(await runner.waitForExit(), { code: 3, signal: null });
  }
);

test(
  'waitForExit reports the runner result when no process started',
  { timeout: 10000 },
  async () => {
    const missing = new ProcessRunner(
      { mode: 'exec', file: join(tmpdir(), 'command-stream-251-missing') },
      quiet
    );
    const status = await missing.waitForExit();
    assert.notEqual(missing.result.code, 0);
    assert.deepEqual(status, { code: missing.result.code, signal: null });

    const virtual = new ProcessRunner(
      { mode: 'shell', command: 'echo hello' },
      quiet
    );
    assert.deepEqual(await virtual.waitForExit(), { code: 0, signal: null });
  }
);

// A pipeline settles only after its stages exit, so only a sequence can be
// checked for a child that is still exiting when the runner has settled.
for (const [name, command, settlesEarly] of [
  ['a command sequence', (child) => `true && ${child}`, true],
  // The virtual cat buffers its stdin until EOF. Use native cat to forward
  // the child's readiness message while the upstream stage is still alive.
  ['a pipeline', (child) => `${child} | /bin/cat`, false],
]) {
  test(`waitForExit waits for the processes of ${name}`, posix, async () => {
    await withMarker(async (marker) => {
      const child = [process.execPath, fixture, marker].map(quote).join(' ');
      const runner = new ProcessRunner(
        { mode: 'shell', command: command(child) },
        { ...quiet, killGrace: 1000 }
      );
      const started = ready(runner);
      runner.start();
      await started;

      runner.kill('SIGTERM');
      assert.equal((await runner).code, 143);
      if (settlesEarly) {
        assert.equal(existsSync(marker), false, 'the child is still exiting');
      }

      await runner.waitForExit();
      assert.equal(existsSync(marker), true, 'the child has exited');
    });
  });
}

test(
  'waitForExit observes the destination stopped by a .pipe() kill',
  posix,
  async () => {
    await withMarker(async (marker) => {
      const readyFile = `${marker}.ready`;
      const source = new ProcessRunner(
        { mode: 'shell', command: 'echo input' },
        { ...quiet, capture: true }
      );
      const runner = source.pipe(slowExit([marker, '', readyFile]));
      runner.start();
      try {
        for (
          let attempt = 0;
          attempt < 100 && !existsSync(readyFile);
          attempt++
        ) {
          await delay(20);
        }
        assert.equal(existsSync(readyFile), true, 'the destination started');
      } finally {
        runner.kill();
      }

      assert.equal((await runner).code, 143);
      assert.deepEqual(await runner.waitForExit(), { code: 0, signal: null });
      assert.equal(existsSync(marker), true, 'the destination handled SIGTERM');
    });
  }
);
