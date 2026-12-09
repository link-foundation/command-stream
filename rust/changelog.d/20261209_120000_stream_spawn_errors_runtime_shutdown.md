---
bump: minor
---

### Added

- `OutputStream::wait_for_spawn()` returns the child's PID or the startup error (missing executable, permission denied, missing working directory) as the original `std::io::Error` (#252).
- `OutputStream::try_collect()` collects stdout, stderr and the exit code, or returns the startup error instead of an empty successful result (#252).

### Fixed

- `OutputStream::collect()` no longer reports a failed spawn as an empty run with exit code 0; it now returns a failure code (127/126/1) with the error message in stderr (#252).
- Command package manifests (`run_manifest`) report a missing executable as exit code 127 instead of 0 (#252).
- When the Tokio runtime shuts down while a `StreamingRunner` child is still running, its whole process group is now killed, not just the direct child, so descendants are no longer orphaned (#253).
