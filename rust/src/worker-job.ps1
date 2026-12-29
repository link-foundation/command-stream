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
