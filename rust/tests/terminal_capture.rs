#![cfg(unix)]

use command_stream::terminal::{
    capture_terminal, open_terminal, read_asciicast, TerminalCaptureOptions, TerminalInteraction,
    TerminalKey, TerminalPattern, TerminalResize, TerminalTraceCallback, TerminalTraceEvent,
};
use std::fs;
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tempfile::tempdir;

fn shell_options(script: &str) -> TerminalCaptureOptions {
    TerminalCaptureOptions {
        file: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        cols: 24,
        rows: 6,
        settle_duration: Duration::from_millis(10),
        timeout: Some(Duration::from_secs(3)),
        ..TerminalCaptureOptions::default()
    }
}

#[test]
fn distinguishes_normal_exit_one_from_a_native_signal() {
    use std::os::unix::process::ExitStatusExt;
    use std::sync::{Arc, Mutex};

    let normal = capture_terminal(shell_options("exit 1")).unwrap();
    assert_eq!(normal.exit_code, 1);
    assert_eq!(normal.signal, None);
    assert_eq!(normal.signal_number, None);

    let script = "kill -TERM $$";
    let native = std::process::Command::new("/bin/sh")
        .args(["-c", script])
        .status()
        .unwrap();
    assert_eq!(native.signal(), Some(libc::SIGTERM));

    let exit_events = Arc::new(Mutex::new(Vec::new()));
    let mut options = shell_options(script);
    let events = Arc::clone(&exit_events);
    options.on_trace = Some(TerminalTraceCallback::new(move |trace| {
        if let TerminalTraceEvent::Exit { signal_number, .. } = trace.event {
            events.lock().unwrap().push(signal_number);
        }
    }));
    let signaled = capture_terminal(options).unwrap();
    assert_eq!(signaled.exit_code, 1);
    assert!(signaled.signal.is_some());
    assert_eq!(signaled.signal_number, native.signal());
    assert_eq!(*exit_events.lock().unwrap(), [Some(libc::SIGTERM)]);
}

#[test]
fn live_subscriptions_and_streaming_without_recording() {
    let mut options = shell_options(
        "printf 'ready'; IFS= read -r answer; printf '\\033[2J\\033[Hdone:%s' \"$answer\"",
    );
    options.frames_on_write = true;
    options.recording = false;
    let mut session = open_terminal(options).unwrap();
    let mut changes = session.subscribe_changes();
    let mut frames = session.subscribe();
    session
        .wait_for(
            &TerminalPattern::text("ready"),
            Duration::ZERO,
            Some(Duration::from_secs(2)),
        )
        .unwrap();
    assert_eq!(frames.try_recv().unwrap().text, "ready");
    assert_eq!(changes.try_recv().unwrap().sequence, 1);
    assert_eq!(session.text(false), "ready");
    session
        .send(&TerminalInteraction {
            text: Some("hello".into()),
            key: Some(TerminalKey::Enter),
            ..TerminalInteraction::default()
        })
        .unwrap();
    let capture = session.finish().unwrap();
    assert_eq!(capture.frames.len(), 1);
    assert!(capture.frames[0].screen.join("\n").contains("done:hello"));
    assert!(capture.asciicast.events.is_empty());
    assert!(changes.try_recv().is_ok());
}

#[test]
fn cursor_position_replies_can_be_left_to_the_physical_terminal() {
    let script = r#"
stty raw -echo min 0 time 50
printf 'ready'
[ "$(dd bs=1 count=1 2>/dev/null)" = x ] || exit 1
printf '\033[6n'
IFS= read -r replies || exit 1
printf 'replies:%s' "$(printf '%s' "$replies" | tr -cd '0123456789;R')"
"#;
    for (auto_reply, reply) in [(true, "\x1b[1;6R"), (false, "\x1b[9;9R")] {
        let mut session = open_terminal(shell_options(script)).expect("session opens");
        if !auto_reply {
            session.set_auto_reply(false);
        }
        let wait_limit = Some(Duration::from_secs(3));
        session
            .wait_for(&TerminalPattern::text("ready"), Duration::ZERO, wait_limit)
            .expect("child enters raw mode");
        session
            .send(&TerminalInteraction {
                text: Some("x".into()),
                ..TerminalInteraction::default()
            })
            .expect("child receives the query trigger");
        session
            .wait_for(
                &TerminalPattern::text("\x1b[6n"),
                Duration::ZERO,
                wait_limit,
            )
            .expect("child sends its query");
        session
            .send(&TerminalInteraction {
                text: Some(if auto_reply {
                    "\n".into()
                } else {
                    format!("{reply}\n")
                }),
                ..TerminalInteraction::default()
            })
            .expect("child receives the delimiter and any physical reply");

        let capture = session.finish().expect("child exits");
        let visible_reply = format!("replies:{}", &reply[2..]);
        assert_eq!(capture.exit_code, 0);
        assert_eq!(capture.output, format!("ready\x1b[6n{visible_reply}"));
        assert!(capture.transcript.contains(&visible_reply));
        let recorded_input: Vec<_> = capture
            .asciicast
            .events
            .iter()
            .filter(|event| event.code == "i")
            .map(|event| event.data.as_str())
            .collect();
        if auto_reply {
            assert_eq!(recorded_input, ["x", reply, "\n"]);
        } else {
            assert_eq!(recorded_input, ["x", "\x1b[9;9R\n"]);
        }
    }
}

#[test]
fn relays_pty_bytes_and_reports_the_child_pid() {
    let script = r#"
stty raw -echo min 0 time 40 || exit 1
printf 'pid:%s\r\nBEGIN\377END split:\342' "$$"
dd bs=1 count=1 of=/dev/null 2>/dev/null || exit 1
printf '\202\254 echo:'
dd bs=1 count=5 2>/dev/null || exit 1
printf '\342\202'
"#;
    let mut session = open_terminal(shell_options(script)).expect("session opens");
    session.set_auto_reply(false);
    let (writer, reader) = mpsc::channel();
    session.on_output_bytes(move |data| writer.send(data.to_vec()).unwrap());

    let mut raw = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(3);
    while raw.last() != Some(&0xe2) && Instant::now() < deadline {
        session.poll().unwrap();
        raw.extend(reader.try_iter().flatten());
    }
    let first = String::from_utf8_lossy(&raw);
    let pid_line = first.lines().next().unwrap();
    let pid: u32 = pid_line.strip_prefix("pid:").unwrap().parse().unwrap();
    assert_eq!(session.pid(), Some(pid));
    assert_eq!(raw.last(), Some(&0xe2));
    assert_eq!(session.output(), format!("{pid_line}\r\nBEGIN�END split:"));

    let expected = [
        pid_line.as_bytes(),
        b"\r\nBEGIN\xffEND split:\xe2\x82\xac echo:\x00\x80\xff\x1bx\xe2\x82",
    ]
    .concat();
    session.write_bytes(b"!\x00\x80\xff\x1bx").unwrap();
    let capture = session.finish().expect("child exits");
    raw.extend(reader.try_iter().flatten());
    assert_eq!(capture.exit_code, 0);
    assert_eq!(raw, expected);
    assert_eq!(capture.output, String::from_utf8_lossy(&expected));
    assert!(
        capture.transcript.contains("split:€ echo:"),
        "unexpected transcript: {:?}",
        capture.transcript
    );
    assert_eq!(
        capture
            .asciicast
            .events
            .iter()
            .map(|event| event.data.as_str())
            .collect::<String>(),
        capture.output
    );
}

#[test]
fn invalid_dimensions_are_rejected_before_spawning() {
    let mut options = shell_options("exit 0");
    options.cols = 0;
    assert!(open_terminal(options)
        .err()
        .unwrap()
        .to_string()
        .contains("dimensions"));
}

#[test]
fn drives_input_control_keys_and_terminal_resize() {
    let script = r#"
printf '\033[2J\033[Hready:'
stty size
IFS= read -r answer
printf '\033[2J\033[Huser:%s\nwaiting-resize\n' "$answer"
while [ "$(stty size)" != "10 40" ]; do sleep 0.01; done
printf '\033[2J\033[Huser:%s\nassistant:done\nresized:' "$answer"
stty size
"#;
    let mut options = shell_options(script);
    options.interactions = vec![
        TerminalInteraction {
            after: None,
            after_regex: Some(r"ready:\d+ \d+".into()),
            idle_duration: Duration::from_millis(30),
            text: Some("hello".into()),
            key: Some(TerminalKey::Enter),
            resize: None,
        },
        TerminalInteraction {
            after: Some("waiting-resize".into()),
            after_regex: None,
            idle_duration: Duration::ZERO,
            text: None,
            key: None,
            resize: Some(TerminalResize { cols: 40, rows: 10 }),
        },
    ];

    let capture = capture_terminal(options).expect("capture should complete");

    assert_eq!(capture.exit_code, 0);
    assert_eq!(capture.interaction_count, 2);
    assert!(capture.transcript.contains("user:hello"));
    assert!(capture.transcript.contains("assistant:done"));
    assert!(capture.transcript.contains("resized:10 40"));
    assert!(capture
        .asciicast
        .events
        .iter()
        .any(|event| event.code == "i" && event.data == "\r"));
    assert!(capture
        .asciicast
        .events
        .iter()
        .any(|event| event.code == "r" && event.data == "40x10"));
    assert!(
        capture
            .asciicast
            .events
            .iter()
            .find(|event| event.code == "i")
            .expect("input event")
            .time
            >= 0.02
    );
}

#[test]
fn retains_settled_repaints_scrollback_and_repeated_states_in_order() {
    let script = r#"
printf '\033[2J\033[Halpha\n'
sleep 0.06
printf '\033[2J\033[Hbeta\n'
sleep 0.06
printf '\033[2J\033[Halpha\n'
"#;

    let capture = capture_terminal(shell_options(script)).expect("capture should complete");
    let states: Vec<&str> = capture
        .frames
        .iter()
        .filter_map(|frame| frame.lines.first().map(String::as_str))
        .collect();

    assert_eq!(states, vec!["alpha", "beta", "alpha"]);
    assert_eq!(capture.transcript, "alpha\nbeta\nalpha");
}

#[test]
fn retains_a_state_when_a_later_repaint_is_split_across_output_chunks() {
    let mut options = shell_options(
        "printf '\\033[2J\\033[Hfirst-state'; sleep 0.02; printf '\\033[2'; \
         sleep 0.02; printf 'J\\033[Hsecond-state'",
    );
    options.settle_duration = Duration::from_millis(100);

    let capture = capture_terminal(options).expect("capture should complete");

    assert_eq!(capture.transcript, "first-state\nsecond-state");
}

#[test]
fn retains_lines_after_they_scroll_off_the_visible_terminal() {
    // A line is retained once its screen settles, so the pauses must outlast
    // scheduler stalls on a loaded runner: with short ones, two writes can be
    // read as one chunk and the earlier line scrolls off unseen.
    let mut options = shell_options(
        "printf 'one\\r\\n'; sleep 0.25; printf 'two\\r\\n'; sleep 0.25; \
         printf 'three\\r\\n'; sleep 0.25; printf 'four\\r\\n'",
    );
    options.rows = 2;

    let capture = capture_terminal(options).expect("capture should complete");

    for line in ["one", "two", "three", "four"] {
        assert!(
            capture.transcript.lines().any(|seen| seen == line),
            "{line}"
        );
    }
}

#[test]
fn writes_replay_artifacts_and_preserves_partial_capture_on_timeout() {
    let artifacts = tempdir().expect("artifact directory");
    let mut options = shell_options("printf 'waiting for input'; sleep 5");
    options.timeout = Some(Duration::from_millis(100));
    options.artifact_directory = Some(artifacts.path().into());

    let error = capture_terminal(options).expect_err("capture should time out");
    let partial = error.partial_capture().expect("partial capture");

    assert!(partial.output.contains("waiting for input"));
    for name in [
        "transcript.txt",
        "frames.json",
        "session.cast",
        "snapshot.svg",
        "recording.svg",
        "recording.gif",
    ] {
        assert!(artifacts.path().join(name).is_file(), "{name}");
    }
    let animation = fs::read_to_string(artifacts.path().join("recording.svg")).expect("animation");
    assert!(animation.contains("<animate"));
    let cast = read_asciicast(artifacts.path().join("session.cast")).expect("asciicast");
    assert_eq!(cast.header.version, 2);
    assert!(cast.events.iter().any(|event| event.code == "o"));
}

#[test]
fn keeps_a_session_open_for_input_that_arrives_later() {
    let script = r#"
printf 'auth-url: https://example.test/device?code=42\n'
IFS= read -r code
printf 'logged-in:%s\n' "$code"
"#;
    let mut session = open_terminal(shell_options(script)).expect("session opens");
    session
        .wait_for(
            &TerminalPattern::regex(r"auth-url: (\S+)").expect("valid regex"),
            Duration::from_millis(30),
            None,
        )
        .expect("auth url arrives");
    assert!(session
        .output()
        .contains("https://example.test/device?code=42"));

    // The code only becomes available much later; nothing may kill the child.
    std::thread::sleep(Duration::from_millis(400));
    assert!(session.running());

    session
        .send(&TerminalInteraction {
            text: Some("42".into()),
            key: Some(TerminalKey::Enter),
            ..TerminalInteraction::default()
        })
        .expect("code is typed");
    session
        .wait_for(
            &TerminalPattern::text("logged-in:42"),
            Duration::ZERO,
            Some(Duration::from_secs(5)),
        )
        .expect("login completes");

    // The fixture exits on its own; wait for that instead of racing close()
    // against it, because a kill during exit reports a signal exit code.
    let capture = session.finish().expect("session finishes");
    assert_eq!(capture.exit_code, 0);
    assert!(capture.transcript.contains("logged-in:42"));
    assert!(capture
        .asciicast
        .events
        .iter()
        .any(|event| event.code == "i"));
}

#[test]
fn rejects_empty_live_interactions_without_writing_input() {
    let script = r#"
printf 'waiting for input\n'
IFS= read -r answer
printf 'seen:%s\n' "$answer"
"#;
    let mut session = open_terminal(shell_options(script)).expect("session opens");
    session
        .wait_for(
            &TerminalPattern::text("waiting for input"),
            Duration::ZERO,
            Some(Duration::from_secs(5)),
        )
        .expect("prompt arrives");

    let failure = session
        .send(&TerminalInteraction::default())
        .expect_err("empty interaction is rejected");
    assert!(failure.to_string().contains("invalid terminal interaction"));
    assert!(failure.to_string().contains("text"));
    assert!(failure.to_string().contains("after"));

    session
        .send(&TerminalInteraction {
            text: Some("ok".into()),
            key: Some(TerminalKey::Enter),
            ..TerminalInteraction::default()
        })
        .expect("valid input is sent");
    session
        .wait_for(
            &TerminalPattern::text("seen:ok"),
            Duration::ZERO,
            Some(Duration::from_secs(5)),
        )
        .expect("valid input reaches the terminal");
    let capture = session.close().expect("session closes");
    assert!(capture.transcript.contains("seen:ok"));
}

#[test]
fn validates_initial_interactions_before_opening_a_terminal() {
    let mut options = shell_options("");
    options.file = "/command-stream/missing-executable".into();
    options.interactions = vec![TerminalInteraction::default()];

    let failure = open_terminal(options)
        .err()
        .expect("empty initial interaction is rejected");
    assert!(failure.to_string().contains("invalid terminal interaction"));
}

#[test]
fn allows_an_interaction_whose_only_purpose_is_to_wait() {
    let mut session =
        open_terminal(shell_options("printf 'ready\n'; sleep 1")).expect("session opens");
    session
        .send(&TerminalInteraction {
            after: Some("ready".into()),
            ..TerminalInteraction::default()
        })
        .expect("wait-only interaction is accepted");

    let capture = session.close().expect("session closes");
    assert!(capture.transcript.contains("ready"));
    assert!(!capture
        .asciicast
        .events
        .iter()
        .any(|event| event.code == "i"));
}

#[test]
fn reports_wait_for_timeouts_and_sends_after_exit() {
    let mut session = open_terminal(shell_options("printf 'bye\\n'")).expect("session opens");
    let failure = session
        .wait_for(
            &TerminalPattern::text("never-printed"),
            Duration::ZERO,
            Some(Duration::from_millis(100)),
        )
        .expect_err("wait_for gives up");
    assert!(
        failure.to_string().contains("timed out")
            || failure.to_string().contains("terminal exited"),
        "unexpected error: {failure}"
    );

    let capture = session.close().expect("session closes");
    assert!(capture.transcript.contains("bye"));
}

#[test]
fn closes_a_child_that_never_exits_on_its_own() {
    let mut session = open_terminal(shell_options(
        "printf 'waiting for input\\n'; while true; do sleep 0.05; done",
    ))
    .expect("session opens");
    session
        .wait_for(
            &TerminalPattern::text("waiting for input"),
            Duration::ZERO,
            Some(Duration::from_secs(5)),
        )
        .expect("prompt arrives");
    let capture = session.close().expect("session closes");
    assert!(capture.transcript.contains("waiting for input"));
}

#[test]
fn requires_a_file_for_both_entry_points() {
    let options = TerminalCaptureOptions::default();
    assert!(capture_terminal(options.clone())
        .expect_err("capture rejects an empty file")
        .to_string()
        .contains("capture_terminal requires a file"));
    assert!(open_terminal(options)
        .err()
        .expect("session rejects an empty file")
        .to_string()
        .contains("open_terminal requires a file"));
}
