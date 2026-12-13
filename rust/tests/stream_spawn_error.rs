//! Startup errors stay visible through `StreamingRunner` streams (issue #252).
use command_stream::{OutputChunk, StreamingRunner};
use std::io::ErrorKind;

fn missing() -> StreamingRunner {
    StreamingRunner::from_argv("/this-command-does-not-exist", [] as [&str; 0])
}

/// A file that exists but has no execute permission.
#[cfg(unix)]
fn not_executable(directory: &tempfile::TempDir) -> std::path::PathBuf {
    let path = directory.path().join("not-executable");
    std::fs::write(&path, "plain text, not a program\n").unwrap();
    path
}

fn io_kind(error: &command_stream::Error) -> ErrorKind {
    match error {
        command_stream::Error::Io(error) => error.kind(),
        other => panic!("expected an IO error, got {other:?}"),
    }
}

#[tokio::test]
async fn wait_for_spawn_reports_a_missing_executable() {
    let mut stream = missing().stream();
    let error = stream.wait_for_spawn().await.unwrap_err();
    assert_eq!(io_kind(&error), ErrorKind::NotFound);
    // The streamed error is the same one `StreamingRunner::collect` returns.
    let collected = missing().collect().await.unwrap_err();
    assert_eq!(error.to_string(), collected.to_string());
    // The compatibility wrapper keeps its `None`.
    assert_eq!(missing().stream().wait_for_pid().await, None);
    assert!(stream.next().await.is_none());
}

#[tokio::test]
async fn try_collect_reports_a_missing_executable() {
    let error = missing().stream().try_collect().await.unwrap_err();
    assert_eq!(io_kind(&error), ErrorKind::NotFound);
    assert_eq!(error.code(), Some(127));
}

#[tokio::test]
async fn collect_reports_a_failed_spawn_as_a_failure() {
    let (stdout, stderr, code) = missing().stream().collect().await;
    assert_eq!(code, 127, "a missing executable must not look like success");
    assert!(stdout.is_empty());
    let expected = missing().collect().await.unwrap_err();
    let command_stream::Error::Io(expected) = expected else {
        panic!("expected an IO error");
    };
    assert_eq!(String::from_utf8(stderr).unwrap(), expected.to_string());
}

#[cfg(unix)]
#[tokio::test]
async fn startup_reports_a_permission_failure() {
    let directory = tempfile::tempdir().unwrap();
    let path = not_executable(&directory);
    let runner = || StreamingRunner::from_argv(&path, [] as [&str; 0]);

    let error = runner().stream().wait_for_spawn().await.unwrap_err();
    assert_eq!(io_kind(&error), ErrorKind::PermissionDenied);

    let error = runner().stream().try_collect().await.unwrap_err();
    assert_eq!(io_kind(&error), ErrorKind::PermissionDenied);
    assert_eq!(error.code(), Some(126));

    let (_, _, code) = runner().stream().collect().await;
    assert_eq!(code, 126);

    let error = runner().collect().await.unwrap_err();
    assert_eq!(io_kind(&error), ErrorKind::PermissionDenied);
}

#[tokio::test]
async fn startup_reports_a_missing_working_directory() {
    let directory = tempfile::tempdir().unwrap();
    let cwd = directory.path().join("missing");
    let program = if cfg!(windows) { "cmd" } else { "true" };
    // Windows reports ERROR_DIRECTORY for this path, while Unix reports ENOENT.
    let expected = std::process::Command::new(program)
        .current_dir(&cwd)
        .spawn()
        .unwrap_err();
    let runner = StreamingRunner::from_argv(program, [] as [&str; 0]).cwd(&cwd);
    let mut stream = runner.stream();
    let command_stream::Error::Io(error) = stream.wait_for_spawn().await.unwrap_err() else {
        panic!("expected an IO error");
    };
    assert_eq!(error.kind(), expected.kind());
    assert_eq!(error.raw_os_error(), expected.raw_os_error());
    assert!(stream.try_collect().await.is_err());
}

#[tokio::test]
async fn a_successful_spawn_still_reports_its_pid_and_status() {
    let (program, args): (&str, &[&str]) = if cfg!(windows) {
        ("cmd", &["/C", "exit 3"])
    } else {
        ("sh", &["-c", "printf hi; exit 3"])
    };
    let mut stream = StreamingRunner::from_argv(program, args).stream();
    let pid = stream.wait_for_spawn().await.unwrap();
    assert!(pid > 0);
    assert_eq!(stream.wait_for_pid().await, Some(pid));
    let (_, _, code) = stream.try_collect().await.unwrap();
    assert_eq!(code, 3);
}

#[tokio::test]
async fn try_collect_keeps_an_exit_status_consumed_by_next() {
    let (program, args): (&str, &[&str]) = if cfg!(windows) {
        ("cmd", &["/C", "exit 4"])
    } else {
        ("sh", &["-c", "exit 4"])
    };
    let mut stream = StreamingRunner::from_argv(program, args).stream();
    while let Some(chunk) = stream.next().await {
        if let OutputChunk::Exit(code) = chunk {
            assert_eq!(code, 4);
            break;
        }
    }
    let (_, _, code) = stream.try_collect().await.unwrap();
    assert_eq!(code, 4);
}
