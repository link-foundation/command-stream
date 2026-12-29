import assert from 'node:assert/strict';
import { test } from 'node:test';
import { command } from '../src/process-runner.mjs';

const child = command(process.execPath, ['-e', 'process.exit(0)'], {
  stdin: 'ignore',
  capture: false,
});

// Track the exact listener identities on runtimes without getEventListeners.
function sharedSignal() {
  const controller = new AbortController();
  const { signal } = controller;
  const listeners = new Set();
  for (const [method, operation] of [
    ['addEventListener', 'add'],
    ['removeEventListener', 'delete'],
  ]) {
    const original = signal[method].bind(signal);
    signal[method] = (name, callback, options) => {
      if (name === 'abort') {
        listeners[operation](callback);
      }
      return original(name, callback, options);
    };
  }
  return { controller, signal, listeners };
}

test('start and thenable runners release the same shared signal after every exit', async () => {
  const { signal, listeners } = sharedSignal();
  for (const start of [true, false, true, false]) {
    const runner = child.runner(start ? {} : { signal });
    const result = await (start ? runner.start({ signal }) : runner);
    assert.equal(result.code, 0);
    await runner.waitForExit();
    assert.equal(listeners.size, 0);
  }
});

test('startup errors, cancellation and pre-abort release the listener', async () => {
  const { controller, signal, listeners } = sharedSignal();
  const invalid = child.runner({ signal, detached: true });
  invalid.spec.file = 'invalid\0file';
  await assert.rejects(invalid.start());
  assert.equal(listeners.size, 0);

  const runner = child.runner({ signal });
  const result = runner.start();
  assert.equal(listeners.size, 1);
  controller.abort();
  assert.equal(listeners.size, 0);
  await result;
  await runner.waitForExit();
  assert.equal((await child.runner({ signal })).signal, 'SIGTERM');
  assert.equal(listeners.size, 0);
});
