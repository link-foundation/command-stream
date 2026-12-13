import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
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

test(
  'piped foreground commands inherit the caller group and stop by PID',
  { skip: process.platform !== 'linux' },
  () => {
    const entry = JSON.stringify(new URL('../src/$.mjs', import.meta.url).href);
    const script = `
      import assert from 'node:assert/strict';
      import { execFileSync } from 'node:child_process';
      import { command, exec, ProcessRunner } from ${entry};
      const group = (pid) =>
        Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)]));
      const caller = group(process.pid);
      const childGroup = 'ps -o pgid= -p "$$"';
      const options = { stdin: 'inherit', interactive: true, capture: true, mirror: false };
      const inherited = await exec('/bin/sh', ['-c',
        childGroup + '; IFS= read -r line; printf "%s" "$line"; printf detail >&2'
      ], { ...options, processGroup: 'inherit', detached: false });
      assert.equal(inherited.code, 0);
      assert.equal(String(inherited.stdout).trim(), caller + '\\nredirected');
      assert.equal(String(inherited.stderr), 'detail');
      const automatic = await exec('/bin/sh', ['-c', childGroup], options);
      assert.notEqual(Number(String(automatic.stdout)), caller);

      const pipeline = new ProcessRunner(
        { mode: 'shell', command: "sh -c 'ps -o pgid= -p \\"$$\\"' | cat" },
        { processGroup: 'inherit', mirror: false, stdin: 'ignore' },
      );
      assert.equal(Number(String((await pipeline).stdout)), caller);

      const source = command('/bin/sh', '-c', childGroup).runner();
      const sink = command('/bin/sh', '-c', childGroup + '; exec cat')
        .with({ timeout: 2500 }).runner();
      const piped = await source.pipe(sink).start({ processGroup: 'inherit' });
      assert.equal(piped.code, 0);
      assert.deepEqual(String(piped.stdout).trim().split(/\\s+/).map(Number), [caller, caller]);

      const signals = [];
      const nativeKill = process.kill;
      process.kill = (pid, signal) => {
        signals.push([pid, signal]);
        return nativeKill(pid, signal);
      };
      for (const trigger of ['timer', 'abort']) {
        const abort = new AbortController();
        const runner = new ProcessRunner({
          mode: 'exec', file: '/bin/sh',
          args: ['-c', 'trap "" TERM; printf ready; exec sleep 4'],
        }, {
          processGroup: 'inherit', stdin: 'ignore', mirror: false, killGrace: 20,
          ...(trigger === 'timer' ? { timeout: 500 } : { signal: abort.signal }),
        });
        const ready = new Promise((resolve) => runner.on('stdout', resolve));
        const result = runner.start();
        await ready;
        const pid = runner.pid;
        if (trigger === 'abort') abort.abort();
        assert.equal((await result).code, 143);
        assert.equal((await runner.waitForExit()).signal, 'SIGKILL');
        assert.ok(signals.some(([target, signal]) => target === pid && signal === 'SIGTERM'));
        assert.ok(signals.some(([target, signal]) => target === pid && signal === 'SIGKILL'));
        assert.ok(signals.every(([target]) => target === pid));
        signals.length = 0;
      }
      console.log('verified');
    `;
    const result = spawnSync(process.execPath, ['-e', script], {
      input: 'redirected\n',
      encoding: 'utf8',
      timeout: 8000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'verified');
  }
);
