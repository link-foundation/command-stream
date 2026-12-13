---
'command-stream': minor
---

Add `onOutputBytes`, `session.process.writeBytes()`, and `session.process.pid` for live PTY relays. Unix relays preserve PTY bytes while terminal captures continue to provide decoded UTF-8 text.
