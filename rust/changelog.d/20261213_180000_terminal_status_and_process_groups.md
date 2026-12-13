---
bump: major
---

### Added

- Report the native Unix `signal_number` in terminal captures and exit trace events. Code constructing terminal captures or exhaustively matching exit events must account for the new field.
- Let foreground commands inherit the caller's process group independently of stdio. Set `RunOptions::inherit_process_group` or use `StreamingRunner::inherit_process_group()`. Explicit `RunOptions` literals can use `..Default::default()` for automatic grouping.
