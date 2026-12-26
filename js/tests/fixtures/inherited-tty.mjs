// Run under util-linux script so the runner inherits a real terminal.
import assert from 'node:assert/strict';
import { $, ProcessRunner } from '../../src/$.mjs';

const { stdin } = process;
assert.ok(stdin.isTTY);
const before = stdin.listenerCount('data');
const watchdog = setTimeout(() => {
  console.error('TTY runner pending', stdin.listenerCount('data'), stdin.isRaw);
  process.exit(1);
}, 8000);

async function check(runner, code, trigger) {
  const raw = stdin.isRaw;
  const flowing = stdin.readableFlowing;
  const forwarding = new Promise((resolve) => {
    function added(event) {
      if (event === 'data') {
        stdin.off('newListener', added);
        resolve();
      }
    }
    stdin.on('newListener', added);
  });
  const result = runner.start();
  await forwarding;
  assert.equal(stdin.listenerCount('data'), before + 1);
  assert.equal(stdin.isRaw, true);
  const stop = runner._stopInheritedStdin;
  trigger?.();
  assert.equal((await result).code, code);
  assert.equal(stdin.listenerCount('data'), before);
  assert.equal(stdin.isRaw, raw);
  assert.equal(!!stdin.readableFlowing, !!flowing);
  assert.equal(runner._stopInheritedStdin, null);
  await runner.waitForExit();
  stop();
  assert.equal(stdin.isRaw, raw);
}

if (process.argv[2] === 'closed-input') {
  // Keep the child alive with fd 0 closed so a forwarded byte hits EPIPE.
  const runner = new ProcessRunner(
    {
      mode: 'exec',
      file: '/bin/sh',
      args: ['-c', 'exec 0<&-; echo ready; sleep 1'],
    },
    {
      mirror: false,
    }
  );
  let received = false;
  runner.once('stdout', () => {
    stdin.once('data', () => {
      received = true;
    });
    console.log('send input');
  });
  await check(runner, 0);
  assert.ok(received);
} else {
  for (const mode of ['kill', 'abort', 'timeout']) {
    const controller = new AbortController();
    const signal =
      mode === 'timeout' ? AbortSignal.timeout(100) : controller.signal;
    const runner = $({ mirror: false, signal })`/bin/sleep 3`;
    const start = Date.now();
    await check(runner, 143, () => {
      if (mode === 'kill') {
        runner.kill();
      } else if (mode === 'abort') {
        controller.abort();
      }
    });
    assert.ok(Date.now() - start < 2000);
  }
  await check($({ mirror: false })`/bin/true`, 0);
  stdin.setRawMode(true);
  stdin.resume();
  await check($({ mirror: false })`/bin/true`, 0);
  stdin.setRawMode(false);
  stdin.pause();
}

clearTimeout(watchdog);
console.log('verified');
