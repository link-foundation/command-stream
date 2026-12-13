// Issue #251: the managed runner's cancellation result arrives before the
// child exits. Prints the runner code, the child's exit code at that moment,
// and (after the fix) what runner.waitForExit() reports.
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { ProcessRunner } from '../../js/src/process-runner.mjs';

const runner = new ProcessRunner(
  {
    mode: 'exec',
    file: process.execPath,
    args: [
      '-e',
      "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 250)); console.log('ready'); setTimeout(() => {}, 1500);",
    ],
  },
  { mirror: false, capture: false, killGrace: 1000 }
);
runner.start();
const child = runner.child;
await once(child.stdout, 'data');
runner.kill('SIGTERM');
console.log(
  'runner code',
  (await runner).code,
  'child exitCode',
  child.exitCode
);
if (typeof runner.waitForExit === 'function') {
  console.log(
    'waitForExit',
    await runner.waitForExit(),
    'child exitCode',
    child.exitCode
  );
} else {
  for (let i = 0; i < 30 && child.exitCode === null; i++) {
    await delay(50);
  }
  console.log('later child exitCode', child.exitCode);
}
