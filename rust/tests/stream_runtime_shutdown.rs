//! Owned streaming process groups end with the Tokio runtime (issue #253).
//!
//! These tests drive their own runtime instead of `#[tokio::test]`, because
//! the failure only appears when the runtime is dropped while the stream's
//! background task still owns a running child. The scenario uses `sh`; the
//! Windows process tree is covered in `process_tree.rs`.
#![cfg(unix)]

use command_stream::{OutputChunk, StreamingRunner};
use std::path::{Path, PathBuf};
use std::time::Duration;

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

/// Wait up to two seconds for `marker`, returning whether it appeared.
fn marker_appears(marker: &Path) -> bool {
    for _ in 0..20 {
        if marker.exists() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    marker.exists()
}

/// Start `sh` with a bounded background descendant that writes `marker`
/// after 600 ms, read its first chunk, then shut the runtime down first.
fn run_and_drop_runtime(marker: &Path, drop_stream_first: bool) {
    let runtime = runtime();
    let (stream, first) = runtime.block_on(async {
        let mut stream = StreamingRunner::from_argv(
            "sh",
            [
                "-c",
                "(sleep 0.6; printf alive > \"$1\") & printf ready; wait",
                "sh",
                marker.to_str().unwrap(),
            ],
        )
        .stream();
        let first = tokio::time::timeout(Duration::from_secs(2), stream.next())
            .await
            .expect("the shell did not report readiness");
        (stream, first)
    });
    match first {
        Some(OutputChunk::Stdout(data)) => assert_eq!(data, b"ready"),
        other => panic!("unexpected first chunk: {other:?}"),
    }
    if drop_stream_first {
        // The kill request is queued, but the task never runs to handle it.
        drop(stream);
        drop(runtime);
    } else {
        drop(runtime);
        drop(stream);
    }
}

#[test]
fn runtime_drop_stops_the_owned_process_group() {
    let directory = tempfile::tempdir().unwrap();
    let marker: PathBuf = directory.path().join("marker");
    run_and_drop_runtime(&marker, false);
    assert!(
        !marker_appears(&marker),
        "a descendant outlived the runtime that owned its stream"
    );
}

#[test]
fn runtime_drop_after_stream_drop_stops_the_owned_process_group() {
    let directory = tempfile::tempdir().unwrap();
    let marker: PathBuf = directory.path().join("marker");
    run_and_drop_runtime(&marker, true);
    assert!(
        !marker_appears(&marker),
        "a descendant outlived the runtime that owned its stream"
    );
}

/// A child that already exited disarms the guard: its own background
/// descendant keeps running, exactly as before.
#[test]
fn runtime_drop_after_confirmed_exit_leaves_descendants_alone() {
    let directory = tempfile::tempdir().unwrap();
    let marker: PathBuf = directory.path().join("marker");
    let runtime = runtime();
    let stream = runtime.block_on(async {
        let mut stream = StreamingRunner::from_argv(
            "sh",
            [
                "-c",
                "(sleep 0.6; printf alive > \"$1\") >/dev/null 2>&1 & printf ready",
                "sh",
                marker.to_str().unwrap(),
            ],
        )
        .stream();
        let code = tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(chunk) = stream.next().await {
                if let OutputChunk::Exit(code) = chunk {
                    return code;
                }
            }
            panic!("stream ended without an exit code");
        })
        .await
        .expect("the shell did not exit");
        assert_eq!(code, 0);
        stream
    });
    drop(runtime);
    drop(stream);
    assert!(
        marker_appears(&marker),
        "a process that exited on its own must not have its group killed later"
    );
}
