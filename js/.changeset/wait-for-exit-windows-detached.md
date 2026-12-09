---
'command-stream': minor
---

Add `ProcessRunner#waitForExit()`, which resolves with the real `{ code, signal }` once every process a runner started has exited, including after a managed `kill()` has already finished the runner with its cancellation result (#251). Add the Windows-only `windowsDetached` option; `windowsDetached: false` starts a piped command attached so console programs such as Windows PowerShell keep their stdout (#254).
