use super::TerminalCaptureOptions;
use portable_pty::{Child, CommandBuilder, ExitStatus};
use std::io::Read;
use std::sync::mpsc;

pub(super) fn spawn_reader(mut reader: Box<dyn Read + Send>) -> mpsc::Receiver<Vec<u8>> {
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = [0_u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(length) => {
                    if sender.send(buffer[..length].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    receiver
}

/// Apply `aspect_ratio`, which derives `rows` from `cols` like the JS option.
pub(super) fn command_builder(options: &TerminalCaptureOptions) -> CommandBuilder {
    let mut command = CommandBuilder::new(&options.file);
    command.args(&options.args);
    if let Some(cwd) = &options.cwd {
        command.cwd(cwd);
    }
    if options.env_clear {
        command.env_clear();
    }
    command.env(
        "TERM",
        options
            .env
            .get("TERM")
            .map_or("xterm-256color", String::as_str),
    );
    for (name, value) in &options.env {
        command.env(name, value);
    }
    for name in &options.env_remove {
        command.env_remove(name);
    }
    command.env("COLUMNS", options.cols.to_string());
    command.env("LINES", options.rows.to_string());
    command
}

/// Keep the native signal alongside portable-pty's exit code and description.
pub(super) struct TerminalExitStatus {
    pub(super) status: ExitStatus,
    pub(super) signal_number: Option<i32>,
}

pub(super) fn read_child_exit(
    child: &mut dyn Child,
    blocking: bool,
) -> std::io::Result<Option<TerminalExitStatus>> {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;

        // The native Unix PTY returns std::process::Child. Wait on that same
        // handle before portable-pty converts the signal to a description.
        let child = child.downcast_mut::<std::process::Child>().ok_or_else(|| {
            std::io::Error::other("native Unix PTY did not return a std::process::Child")
        })?;
        let native = if blocking {
            child.wait().map(Some)?
        } else {
            child.try_wait()?
        };
        Ok(native.map(|status| TerminalExitStatus {
            signal_number: status.signal(),
            status: status.into(),
        }))
    }
    #[cfg(not(unix))]
    {
        let status = if blocking {
            child.wait().map(Some)?
        } else {
            child.try_wait()?
        };
        Ok(status.map(|status| TerminalExitStatus {
            status,
            signal_number: None,
        }))
    }
}
