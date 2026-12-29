import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

export function validateWorkerOwnership({
  cleanupWorkers,
  processGroup,
  detached,
}) {
  if (cleanupWorkers !== undefined && typeof cleanupWorkers !== 'boolean') {
    throw new TypeError('cleanupWorkers must be a boolean');
  }
  if (cleanupWorkers && (processGroup === 'inherit' || detached)) {
    throw new TypeError(
      'cleanupWorkers requires an attached runner with its own process group'
    );
  }
}

// Once the leader exits, its exit observer owns all further signals. Never
// let a pending escalation target the old PID after that point.
export const ownedLeader = Symbol('command-stream.ownedLeader');

// Adapted from link-foundation/start#291. The supervisor is the only holder
// of the unnamed job handle. Children inherit membership, never the handle.
// Assigning the supervisor before launch avoids a race with short-lived CLIs.
function supervisorProgram() {
  const script = readFileSync(
    new URL('./worker-job.ps1', import.meta.url),
    'utf8'
  );
  return Buffer.from(script, 'utf16le').toString('base64');
}

function quoteArgument(arg) {
  if (arg && !/[\s"]/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export function spawnWindowsJob(argv, { cwd, env, shell }, stdio) {
  // Keep all user input out of the PowerShell program. Only shell-mode
  // commands pass through cmd, with the same /s /c quoting as Node.
  const file = shell ? process.env.ComSpec || 'cmd.exe' : argv[0];
  const args = shell
    ? `/d /s /c "${argv.join(' ')}"`
    : argv.slice(1).map(quoteArgument).join(' ');
  const powerShell = join(
    process.env.SystemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  return spawn(
    powerShell,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', supervisorProgram()],
    {
      cwd,
      env: {
        ...(env ?? process.env),
        COMMAND_STREAM_JOB_FILE: file,
        COMMAND_STREAM_JOB_ARGS: args,
      },
      stdio,
      windowsHide: true,
    }
  );
}
