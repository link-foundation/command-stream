---
'command-stream': major
---

Upgrade native spawning to cross-spawn 8 and require Node.js 22.13.0 or later. Keep `spawn` and `spawn.sync` callable in ESM and CommonJS, and support the v8 `spawnSync` export at `command-stream/cross-spawn`. The adapter uses cross-spawn 8's Windows command lookup and native launch results.
