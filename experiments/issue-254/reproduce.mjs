// Issue #254: on Windows, a detached PowerShell can exit with code 0 and empty
// stdout. Compares Node's attached and detached spawns with ProcessRunner's
// default and `windowsDetached: false`. Run on Windows:
//   node experiments/issue-254/reproduce.mjs
// It inspects only its own bounded child and prints whether its command line
// was captured, without printing the command line itself.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { ProcessRunner } from '../../js/src/process-runner.mjs';

if (process.platform !== 'win32') {
  console.log('Windows only; windowsDetached is ignored on', process.platform);
  process.exit(0);
}

const child = spawn(
  process.execPath,
  ['-e', 'setTimeout(() => {}, 15000)', '--', '--probe=known-child'],
  { stdio: 'ignore' }
);
const childClosed = once(child, 'close');
try {
  await once(child, 'spawn');
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Get-CimInstance Win32_Process -Filter 'ProcessId = ${child.pid}' | Select-Object -ExpandProperty CommandLine`,
  ];
  for (const detached of [false, true]) {
    const probe = spawn('powershell.exe', args, {
      detached,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let stdout = '';
    probe.stdout.setEncoding('utf8');
    probe.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    const [code] = await once(probe, 'close');
    console.log('node spawn', {
      detached,
      code,
      length: stdout.length,
      hasChild: stdout.includes('--probe=known-child'),
    });
  }
  for (const windowsDetached of [undefined, false]) {
    const { code, stdout } = await new ProcessRunner(
      { mode: 'exec', file: 'powershell.exe', args },
      { mirror: false, capture: true, stdin: 'ignore', windowsDetached }
    );
    const text = String(stdout);
    console.log('ProcessRunner', {
      windowsDetached,
      code,
      length: text.length,
      hasChild: text.includes('--probe=known-child'),
    });
  }
} finally {
  child.kill();
  await childClosed;
}
