import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { command } from '../src/process-runner.mjs';

function alive(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return !stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
    }
    return true;
  } catch {
    return false;
  }
}

function launcher(mode, options) {
  const leader = `
    const worker = require('node:child_process').spawn(
      process.execPath, ['-e', 'setTimeout(() => {}, 5000)'],
      { stdio: '${mode === 'pipes' ? 'inherit' : 'ignore'}',
        detached: process.platform === 'win32' }
    );
    console.log(worker.pid);
    worker.unref();
    ${['abort', 'timeout'].includes(mode) ? 'setTimeout(() => {}, 6000)' : ''}
    process.exitCode = ${mode === 'failure' ? 17 : 0};
  `;
  return command(process.execPath, ['-e', leader], {
    stdin: 'ignore',
    capture: false,
    ...options,
  }).runner();
}

for (const mode of [
  'default',
  'normal',
  'failure',
  'pipes',
  'abort',
  'timeout',
]) {
  test(`worker lifetime on ${mode}`, { timeout: 9500 }, async () => {
    const controller = new AbortController();
    const runner = launcher(mode, {
      signal: controller.signal,
      timeout:
        mode === 'timeout' ? (process.platform === 'win32' ? 3500 : 650) : 0,
    });
    let output = '';
    runner.on('stdout', (chunk) => {
      output += chunk;
      if (mode === 'abort' && output.includes('\n')) {
        controller.abort();
      }
    });
    const result = await runner.start(
      mode === 'default' ? {} : { cleanupWorkers: true }
    );
    const status = await runner.waitForExit();
    const pid = Number(output.trim());
    assert.ok(
      Number.isInteger(pid) && pid > 0,
      `worker PID missing, exit ${result.code}`
    );
    try {
      if (mode === 'timeout') {
        assert.equal(result.timedOut, true);
      } else if (mode === 'abort') {
        assert.equal(result.signal, 'SIGTERM');
      } else {
        assert.equal(status.code, mode === 'failure' ? 17 : 0);
        assert.equal(result.code, status.code);
      }
      // Job termination on Windows can complete just after supervisor exit.
      if (mode !== 'default' && process.platform === 'win32') {
        for (let count = 0; count < 20 && alive(pid); count++) {
          await delay(10);
        }
      }
      assert.equal(alive(pid), mode === 'default');
    } finally {
      if (alive(pid)) {
        process.kill(pid, 'SIGKILL');
      }
    }
  });
}

test('ownership cannot target an inherited group or fire-and-forget process', () => {
  for (const options of [{ processGroup: 'inherit' }, { detached: true }]) {
    assert.throws(
      () => launcher('normal', { ...options, cleanupWorkers: true }),
      /cleanupWorkers/
    );
  }
});
