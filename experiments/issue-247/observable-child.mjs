// Run with Node.js or Bun from a checkout with the JS dependencies installed.
import { ProcessRunner } from '../../js/src/process-runner.mjs';

function command(script, options, args = []) {
  return new ProcessRunner(
    { mode: 'exec', file: process.execPath, args: ['-e', script, ...args] },
    { mirror: false, ...options }
  );
}

function ready(runner, startOptions) {
  return new Promise((resolve, reject) => {
    runner.once('stdout', resolve);
    runner.start(startOptions).catch(reject);
  });
}

function report(result) {
  console.log(JSON.stringify(result));
}

const interrupt = () => {};
if (process.argv[2] === 'interrupt') {
  const script = `
    process.on('SIGINT', () => process.exit(130));
    process.stdout.write('ready');
    setTimeout(() => {}, 400);
  `;
  process.on('SIGINT', interrupt);
  const caller = command(script, { capture: false, interruption: 'caller' });
  const callerRegisteredHandler = process.listenerCount('SIGINT') !== 1;
  const managed = command(script, { capture: false, interruption: 'caller' });
  const overridden = command(script, { capture: false });
  await Promise.all([
    ready(caller),
    ready(managed, { interruption: 'managed' }),
    ready(overridden, { interruption: 'caller' }),
  ]);
  process.emit('SIGINT');
  const managedResult = await managed;
  const callerRetainedHandler = process.listenerCount('SIGINT') !== 1;
  const results = await Promise.all([managedResult, caller, overridden]);
  report({
    callerRegisteredHandler,
    callerRetainedHandler,
    codes: results.map(({ code }) => code),
  });
} else if (['observe', 'abort'].includes(process.argv[2])) {
  const abort = process.argv[2] === 'abort';
  const controller = new AbortController();
  const runner = command(
    `process.on('SIGTERM', () => {
      setTimeout(() => {
        process.stderr.write('flushed', () => process.exit(4));
      }, 30);
    });
    process.stdout.write('ready');
    setTimeout(() => process.exit(5), 2000);`,
    abort
      ? { killGrace: 1000, interruption: 'caller', signal: controller.signal }
      : { killGrace: 1000 }
  );
  const before = abort ? undefined : runner.detach();
  await ready(runner);
  // Keep the supervisor alive so it can observe an unreferenced child.
  const keepAlive = setTimeout(() => {}, 2500);
  try {
    let detached;
    if (abort) {
      controller.abort();
    } else {
      detached = [before, runner.detach(), runner.detach()];
      process.on('SIGINT', interrupt);
      process.emit('SIGINT');
      runner.kill();
    }
    const { code, signal, stdout, stderr } = await runner;
    detached?.push(runner.detach());
    report({
      detached,
      out: String(stdout),
      err: String(stderr),
      code,
      signal,
    });
  } finally {
    clearTimeout(keepAlive);
  }
} else if (process.argv[2] === 'outlive') {
  const [stdin, trigger, proof] = process.argv.slice(3);
  const runner = command(
    `const { existsSync, writeFileSync } = require('node:fs');
    const [trigger, proof] = process.argv.slice(-2);
    const poll = setInterval(() => {
      if (existsSync(trigger)) {
        writeFileSync(proof, String(process.pid));
        clearInterval(poll);
        clearTimeout(deadline);
      }
    }, 20);
    const deadline = setTimeout(() => clearInterval(poll), 4000);
    process.stdout.write('ready');`,
    { stdin, capture: false },
    [trigger, proof]
  );
  await ready(runner);
  report({ detached: runner.detach(), pid: runner.pid });
}
