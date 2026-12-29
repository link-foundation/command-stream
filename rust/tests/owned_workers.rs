//! A finite worker holds stdout open beyond the launcher's exit. Its write
//! would reach a file even if the parent abandoned the pipe without killing it.
use command_stream::{ProcessRunner, RunOptions, StdinOption, StreamingRunner};

#[cfg(unix)]
#[tokio::test]
async fn stop_owned_workers_before_draining_inherited_pipes() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("worker");
    let script = r#"(sleep 1; echo leaked >> "$1") & echo started; exit 17"#;
    let args = ["-c", script, "leader", marker.to_str().unwrap()];
    let options = RunOptions {
        mirror: false,
        stdin: StdinOption::Null,
        ..Default::default()
    };
    let mut runner = ProcessRunner::from_argv("sh", args, options).cleanup_workers();
    let stream = StreamingRunner::from_argv("sh", args).cleanup_workers();
    let (first, second) = tokio::join!(runner.run(), stream.collect());
    for result in [first.unwrap(), second.unwrap()] {
        assert_eq!(result.code, 17);
        assert_eq!(result.stdout, "started\n");
    }
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    assert!(!marker.exists());
}

#[tokio::test]
async fn reject_unowned_groups() {
    let options = RunOptions {
        inherit_process_group: true,
        stdin: StdinOption::Null,
        ..Default::default()
    };
    let mut runner = ProcessRunner::from_argv("never-spawn", ["unused"], options).cleanup_workers();
    assert!(runner
        .run()
        .await
        .unwrap_err()
        .to_string()
        .contains("private process group"));
    let stream = StreamingRunner::new("never-spawn").cleanup_workers();
    assert!(stream.detach().is_err());
    assert!(StreamingRunner::new("never-spawn")
        .inherit_process_group()
        .cleanup_workers()
        .collect()
        .await
        .unwrap_err()
        .to_string()
        .contains("private process group"));
}

#[cfg(windows)]
#[tokio::test]
async fn job_supervisor_propagates_exit_code_and_arguments() {
    let stream = StreamingRunner::from_argv(
        "powershell.exe",
        [
            "-NoProfile",
            "-Command",
            "Write-Output 'worker job'; exit 17",
        ],
    )
    .cleanup_workers();
    let result = stream.collect().await.unwrap();
    assert_eq!(result.code, 17, "{}", result.stderr);
    assert_eq!(result.stdout.trim(), "worker job");
}
