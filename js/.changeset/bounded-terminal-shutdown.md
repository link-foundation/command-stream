---
'command-stream': patch
---

Bound PTY shutdown after a capture deadline or stop marker by escalating from SIGTERM to SIGKILL. Preserve the partial capture and selected artifacts when the deadline expires.
