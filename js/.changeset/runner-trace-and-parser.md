---
'command-stream': patch
---

Remove the vulnerable transitive semver dependency from fresh npm installs. Honor per-command `trace: false` throughout ProcessRunner execution and omit child environment values from trace option summaries.
