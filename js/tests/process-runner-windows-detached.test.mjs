// Issue #254: on Windows, Command Stream starts piped commands with Node's
// `detached` flag, and a detached Windows PowerShell can exit with code 0 and
// empty stdout. `windowsDetached: false` starts such a command attached so its
// piped stdout stays readable. Other platforms ignore the option.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { ProcessRunner } from '../src/process-runner.mjs';

const windows = { skip: process.platform !== 'win32', timeout: 60000 };
const posix = { skip: process.platform === 'win32', timeout: 10000 };
const quiet = { mirror: false, capture: true, stdin: 'ignore' };

function powershell(command, options) {
  return new ProcessRunner(
    {
      mode: 'exec',
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', command],
    },
    { ...quiet, ...options }
  );
}

test(
  'windowsDetached: false keeps attached PowerShell stdout',
  windows,
  async () => {
    const result = await powershell("Write-Output 'attached-output'", {
      windowsDetached: false,
    });
    assert.equal(result.code, 0);
    assert.match(String(result.stdout), /attached-output/);
  }
);

test(
  'windowsDetached: false lets PowerShell list a live process',
  windows,
  async () => {
    // The reproduction from the issue: list a known child's command line.
    const child = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)', '--', '--probe=known-child'],
      { stdio: 'ignore' }
    );
    const closed = once(child, 'close');
    try {
      await once(child, 'spawn');
      const result = await powershell(
        `Get-CimInstance Win32_Process -Filter 'ProcessId = ${child.pid}' | Select-Object -ExpandProperty CommandLine`,
        { windowsDetached: false }
      );
      assert.equal(result.code, 0);
      assert.ok(String(result.stdout).length > 0, 'stdout is not empty');
      assert.ok(String(result.stdout).includes('--probe=known-child'));
    } finally {
      child.kill();
      await closed;
    }
  }
);

test('windowsDetached must be a boolean', { timeout: 10000 }, async () => {
  const spec = {
    mode: 'exec',
    file: process.execPath,
    args: ['-e', "console.log('ran')"],
  };
  assert.throws(
    () => new ProcessRunner(spec, { windowsDetached: 'no' }),
    /windowsDetached must be a boolean/
  );
  assert.throws(
    () => new ProcessRunner(spec, quiet).start({ windowsDetached: 0 }),
    /windowsDetached must be a boolean/
  );
  for (const windowsDetached of [true, false, undefined]) {
    const result = await new ProcessRunner(spec, { ...quiet, windowsDetached });
    assert.equal(result.code, 0);
    assert.equal(String(result.stdout), 'ran\n');
  }
});

test(
  'windowsDetached does not change POSIX process groups',
  posix,
  async () => {
    const runner = new ProcessRunner(
      {
        mode: 'exec',
        file: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
      },
      { ...quiet, windowsDetached: false }
    );
    runner.start();
    try {
      const pid = runner.child.pid;
      const pgid = execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)])
        .toString()
        .trim();
      assert.equal(Number(pgid), pid, 'the child still leads its own group');
    } finally {
      runner.kill('SIGKILL');
      await runner;
    }
  }
);
