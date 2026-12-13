---
'command-stream': minor
---

Use Bun's native PTY on Unix without a Node executable or the node-pty addon. Add the Unix `processGroup: 'inherit'` option for asynchronous commands with redirected or piped stdio.
