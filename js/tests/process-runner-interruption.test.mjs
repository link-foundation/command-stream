import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ProcessRunner } from 'command-stream/process-runner';

const probe = fileURLToPath(
  new URL('../../experiments/issue-247/observable-child.mjs', import.meta.url)
);
const execute = promisify(execFile);
const posix = { skip: process.platform === 'win32', timeout: 5000 };

test('only managed children receive forwarded SIGINT', posix, async () => {
  const { stdout } = await execute(process.execPath, [probe, 'interrupt']);
  assert.deepEqual(JSON.parse(stdout), {
    callerRegisteredHandler: false,
    callerRetainedHandler: false,
    codes: [130, 0, 0],
  });
});

test(
  'detaching a live child preserves its streams, signal handling and actual exit',
  posix,
  async () => {
    const { stdout } = await execute(process.execPath, [probe, 'observe']);
    assert.deepEqual(JSON.parse(stdout), {
      detached: [false, true, true, false],
      out: 'ready',
      err: 'flushed',
      code: 4,
      signal: null,
    });
  }
);

test(
  'aborting a caller-owned child reports its actual exit',
  posix,
  async () => {
    const { stdout } = await execute(process.execPath, [probe, 'abort']);
    assert.deepEqual(JSON.parse(stdout), {
      out: 'ready',
      err: 'flushed',
      code: 4,
      signal: null,
    });
  }
);

for (const stdin of ['inherit', 'pipe']) {
  test(
    `a detached child with stdin=${stdin} can outlive its supervisor`,
    { timeout: 8000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'command-stream-detach-'));
      const trigger = join(directory, 'trigger');
      const proof = join(directory, 'proof');
      try {
        const { stdout } = await execute(process.execPath, [
          probe,
          'outlive',
          stdin,
          trigger,
          proof,
        ]);
        const { detached, pid } = JSON.parse(stdout);
        assert.equal(detached, true);
        assert.ok(pid > 0);
        // Only release the child after the supervisor has actually exited.
        await writeFile(trigger, '');
        let reportedPid;
        for (let attempt = 0; attempt < 50 && !reportedPid; attempt++) {
          await delay(20);
          reportedPid = await readFile(proof, 'utf8').catch((error) => {
            if (error.code !== 'ENOENT') {
              throw error;
            }
          });
        }
        assert.equal(reportedPid, String(pid));
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
}

test('validates interruption at construction and before a start override', () => {
  const spec = { mode: 'exec', file: process.execPath, args: ['--version'] };
  assert.throws(
    () => new ProcessRunner(spec, { interruption: 'invalid' }),
    TypeError
  );
  const runner = new ProcessRunner(spec, { interruption: 'caller' });
  try {
    assert.throws(() => runner.start({ interruption: 'invalid' }), TypeError);
  } finally {
    runner.kill();
  }
});
