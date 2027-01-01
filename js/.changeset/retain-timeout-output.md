---
'command-stream': patch
---

Keep stdout and stderr captured before a timeout, abort or explicit kill. Interrupted commands report the signal separately and respect per-stream capture limits.
