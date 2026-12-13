# Installation and optional terminal support

The core `$` API and `command-stream/process-runner` work without a native
build toolchain, including production installs with `--ignore-scripts` or
`--omit=optional`. ESM and CommonJS imports both support these installs with
Node.js 22.13.0 or later, or with Bun.

```bash
npm install --omit=dev command-stream
npm install --omit=dev --ignore-scripts command-stream
npm install --omit=dev --omit=optional command-stream
```

The terminal emulator and GIF renderer are optional peer dependencies. Install
the packages for the terminal features you use:

| Feature                                                     | Install                              |
| ----------------------------------------------------------- | ------------------------------------ |
| `TerminalBuffer`, `openTerminal()`, and `captureTerminal()` | `npm install @xterm/headless`        |
| `recording.gif`                                             | `npm install @resvg/resvg-js gifenc` |

When you request an artifact directory, the default selection includes GIF.
Set `artifacts: ['transcript', 'frames', 'cast', 'snapshot', 'recording']` to
write the other formats without the GIF dependencies. Missing peers are
reported when the corresponding feature is used.

On Unix, Bun releases that provide `Bun.Terminal` use the runtime's native
PTY. Install the terminal emulator with `bun add @xterm/headless`.

Node, Windows, and Bun releases without `Bun.Terminal` use a Node helper and
the optional `node-pty` addon. PTY calls on that backend report installation
instructions when the addon is unavailable. Ordinary process execution
works with optional dependencies omitted.

The stable `node-pty` release has no Linux prebuilds, so Linux PTY users need
Python, make, and a C/C++ compiler and must allow its lifecycle scripts. On
Debian or Ubuntu, install `python3` and `build-essential`, then run
`npm install node-pty` and `npm rebuild node-pty` in the consuming project.
For global installations, rebuild in the global prefix with
`npm rebuild --global node-pty` after installing the toolchain.

When using the helper backend, allow `node-pty`'s install scripts in Bun or
npm if the package manager requires a script allowlist.

CI installs the packed package locally and globally in Node 22, 24, and 26
slim containers without Python, make, or C/C++ compilers. Each runtime covers
enabled (explicitly allowlisted on npm 12), disabled, and omitted-optional
installs, with ESM `$`, CommonJS synchronous execution, the lightweight
ProcessRunner entry point, exact argv with spaces, the optional peer diagnostics,
SVG output, and the public PTY error after installing the emulator.
