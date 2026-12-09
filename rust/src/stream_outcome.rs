//! How a [`crate::StreamingRunner`] task ended, kept for its [`crate::OutputStream`].
//!
//! The child is spawned inside a background task, so a failure there used to
//! be visible only through the task's `JoinHandle`, which
//! [`crate::StreamingRunner::stream`] drops. The task now publishes its error
//! on a watch channel before it closes the output channel, so the stream can
//! report it (issue #252).

use tokio::sync::watch;

use crate::Error;

/// A cloneable copy of the error that ended a streaming task.
///
/// [`Error`] is not `Clone`, so the parts needed to rebuild an equivalent
/// error are kept instead. An OS error is rebuilt from its raw code, so it
/// displays exactly as the original did.
#[derive(Debug, Clone)]
pub(crate) enum TaskFailure {
    Io {
        kind: std::io::ErrorKind,
        raw_os_error: Option<i32>,
        message: String,
    },
    Other(String),
}

impl TaskFailure {
    pub(crate) fn new(error: &Error) -> Self {
        match error {
            Error::Io(error) => TaskFailure::Io {
                kind: error.kind(),
                raw_os_error: error.raw_os_error(),
                message: error.to_string(),
            },
            other => TaskFailure::Other(other.to_string()),
        }
    }

    /// An error equivalent to the one the task ended with.
    pub(crate) fn to_error(&self) -> Error {
        match self {
            TaskFailure::Io {
                raw_os_error: Some(code),
                ..
            } => Error::Io(std::io::Error::from_raw_os_error(*code)),
            TaskFailure::Io { kind, message, .. } => {
                Error::Io(std::io::Error::new(*kind, message.clone()))
            }
            TaskFailure::Other(message) => Error::Io(std::io::Error::other(message.clone())),
        }
    }
}

/// Receiving end of the task's failure, if it fails.
pub(crate) type FailureReceiver = watch::Receiver<Option<TaskFailure>>;

/// The error a finished streaming task ended with, or `None` once it is known
/// that the task ended without one. Waits for the task to finish.
pub(crate) async fn task_failure(failure_rx: &mut FailureReceiver) -> Option<Error> {
    // The sender is dropped only after the task published its result, so a
    // closed channel without a value means the task did not fail.
    match failure_rx.wait_for(Option::is_some).await {
        Ok(failure) => failure.as_ref().map(TaskFailure::to_error),
        Err(_) => None,
    }
}

/// The error for a stream whose task ended without reporting an exit status,
/// such as one dropped by a runtime shutdown.
pub(crate) fn ended_without_exit(what: &str) -> Error {
    Error::Io(std::io::Error::other(format!(
        "streaming process task ended before {what}"
    )))
}

/// Exit status reported for a task failure by the infallible collectors,
/// using the shell conventions the JavaScript implementation also follows:
/// 127 for a missing executable, 126 for a permission failure, 1 otherwise.
pub(crate) fn failure_exit_code(error: &Error) -> i32 {
    error.code().unwrap_or(1)
}
