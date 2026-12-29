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
const jobSupervisor = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CommandJob {
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] limits, int size);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  public static void Attach() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    // JobObjectExtendedLimitInformation.BasicLimitInformation.LimitFlags
    byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
    BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length)
        || !AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
  }
}
'@
[CommandJob]::Attach()
$info = New-Object System.Diagnostics.ProcessStartInfo
$info.UseShellExecute = $false
$info.FileName = $env:COMMAND_STREAM_JOB_FILE
$info.Arguments = $env:COMMAND_STREAM_JOB_ARGS
$env:COMMAND_STREAM_JOB_FILE = $null
$env:COMMAND_STREAM_JOB_ARGS = $null
$child = [System.Diagnostics.Process]::Start($info)
try { $child.WaitForExit(); exit $child.ExitCode } finally { $child.Dispose() }
`;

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
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(jobSupervisor, 'utf16le').toString('base64'),
    ],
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
