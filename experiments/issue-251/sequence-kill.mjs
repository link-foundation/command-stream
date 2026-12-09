// Issue #251: does a killed `true && <child>` sequence leave its child running,
// and does waitForExit() resolve once it has exited?
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ProcessRunner } from '../../js/src/process-runner.mjs';

const fixture = fileURLToPath(
  new URL('../../js/tests/fixtures/slow-exit-child.mjs', import.meta.url)
);
const runner = new ProcessRunner(
  { mode: 'shell', command: `true && '${process.execPath}' '${fixture}'` },
  { mirror: false, capture: false, stdin: 'ignore', killGrace: 1000 }
);
const ready = new Promise((resolve) =>
  runner.on('stdout', (c) => String(c).includes('ready') && resolve())
);
runner.start();
await ready;
const ps = () =>
  execSync(
    `ps -o pid,pgid,stat,args -u $(id -u) | grep slow-exit-child | grep -v grep || true`
  ).toString();
console.log('before kill\n' + ps());
runner.kill('SIGTERM');
console.log('result', (await runner).code);
await new Promise((r) => setTimeout(r, 1500));
console.log('1.5s after kill\n' + ps());
console.log(
  'sources',
  runner._exitSources?.length,
  'interrupted',
  !!runner._interruptedExit
);
const timer = setTimeout(() => {
  console.log('waitForExit still pending after 3s\n' + ps());
  process.exit(1);
}, 3000);
console.log('waitForExit', await runner.waitForExit());
clearTimeout(timer);
