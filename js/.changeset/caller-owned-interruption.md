---
'command-stream': minor
---

Add caller-owned interruption for observable ProcessRunner children and a public `detach()` method. Keep the child's streams and actual exit result available while the caller runs.
