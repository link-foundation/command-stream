//! An opt-in lifetime for commands whose workers belong to the caller.

use crate::Result;
use tokio::process::Command;

pub(crate) fn configure(cmd: &mut Command, shared: bool) -> Result<()> {
    if shared {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "worker cleanup requires a private process group",
        )
        .into());
    }
    #[cfg(windows)]
    windows_job(cmd)?;
    cmd.kill_on_drop(true);
    Ok(())
}

/// Only the private group can still belong to us after reaping the leader.
/// Never signal a positive, potentially reused pid here.
pub(crate) async fn finish(pid: Option<u32>) -> Result<()> {
    crate::trace::trace_lazy("ProcessRunner", || format!("Closing worker group {pid:?}"));
    #[cfg(unix)]
    if let Some(id) = pid {
        use nix::sys::signal::{killpg, Signal};
        use nix::unistd::Pid;
        let group = Pid::from_raw(id as i32);
        match killpg(group, Signal::SIGKILL) {
            Ok(()) | Err(nix::errno::Errno::ESRCH) => {}
            #[cfg(target_os = "macos")]
            Err(nix::errno::Errno::EPERM) => {
                // XNU also reports EPERM for a group of zombies after
                // cancellation. Probe for disappearance without signalling again.
                for _ in 0..10 {
                    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    if killpg(group, None) == Err(nix::errno::Errno::ESRCH) {
                        return Ok(());
                    }
                }
                return Err(std::io::Error::from(nix::errno::Errno::EPERM).into());
            }
            Err(error) => return Err(std::io::Error::from(error).into()),
        }
    }
    // On Windows the supervisor's exit closes the last job handle.
    Ok(())
}

#[cfg(windows)]
pub(crate) fn job_env(cmd: &Command) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
    // Restore the supervisor's launch data after env_clear, overrides and
    // removals. These two reserved names never reach the target process.
    cmd.as_std()
        .get_envs()
        .filter_map(|(key, value)| Some((key.to_owned(), value?.to_owned())))
        .collect()
}

#[cfg(windows)]
fn windows_job(cmd: &mut Command) -> Result<()> {
    // The static script joins a job before creating the real command. Pass
    // user input as data, never as part of the PowerShell program.
    let root = std::env::var_os("SystemRoot")
        .ok_or_else(|| std::io::Error::other("SystemRoot is required for worker cleanup"))?;
    let mut supervisor = Command::new(
        std::path::PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
    );
    let child = cmd.as_std();
    let args = child
        .get_args()
        .map(|arg| quote_argument(&arg.to_string_lossy()))
        .collect::<Vec<_>>()
        .join(" ");
    supervisor
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            include_str!("worker-job.ps1"),
        ])
        .env("COMMAND_STREAM_JOB_FILE", child.get_program())
        .env("COMMAND_STREAM_JOB_ARGS", args);
    *cmd = supervisor;
    Ok(())
}

// Windows CRT quoting. Double runs of backslashes before the closing quote
// and before embedded quotes, then escape each embedded quote.
#[cfg(windows)]
fn quote_argument(value: &str) -> String {
    let mut quoted = String::from("\"");
    let mut slashes = 0;
    for c in value.chars() {
        if c == '"' {
            quoted.extend(std::iter::repeat_n('\\', slashes + 1));
        }
        quoted.push(c);
        slashes = if c == '\\' { slashes + 1 } else { 0 };
    }
    quoted.extend(std::iter::repeat_n('\\', slashes));
    quoted.push('"');
    quoted
}
