import { constants } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { trace } from './$.trace.mjs';

const parseMessages = (stream, receive) => {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (line) {
        receive(JSON.parse(line));
      }
    }
  });
};

// Process exit can precede buffered status delivery. Bun/Windows can also omit
// stdout end and process close. After exit, allow buffered data to drain until
// 100 ms of silence (at most 1 s), then release pipes even when EOF never arrives.
const watchHostExit = (host, receive) => {
  let exitCode;
  let stdoutEnded = false;
  let stderrEnded = false;
  let finished = false;
  let quietTimer;
  let deadlineTimer;
  const finish = (code) => {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(quietTimer);
    clearTimeout(deadlineTimer);
    host.stdin.destroy();
    host.stdout.destroy();
    host.stderr.destroy();
    receive(code);
  };
  const finishWithoutEof = () => {
    trace('PTY', 'host pipes did not signal EOF; releasing drained pipes');
    finish(exitCode);
  };
  const deferUntilQuiet = () => {
    if (exitCode !== undefined && !finished) {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(finishWithoutEof, 100);
    }
  };
  const drained = () => {
    if (exitCode !== undefined && stdoutEnded && stderrEnded) {
      finish(exitCode);
    }
  };
  host.on('exit', (code) => {
    trace('PTY', `host exit: ${code}`);
    exitCode = code;
    if (!finished) {
      deadlineTimer = setTimeout(finishWithoutEof, 1000);
      deferUntilQuiet();
    }
    drained();
  });
  host.stdout.on('data', deferUntilQuiet);
  host.stderr.on('data', deferUntilQuiet);
  host.stdout.on('end', () => {
    trace('PTY', 'host stdout drained');
    stdoutEnded = true;
    drained();
  });
  host.stderr.on('end', () => {
    trace('PTY', 'host stderr drained');
    stderrEnded = true;
    drained();
  });
  host.on('close', (code) => {
    trace('PTY', `host close: ${code}`);
    finish(code);
  });
};

const createPtyEvents = (onOutputBytes) => {
  const dataListeners = new Set();
  const exitListeners = new Set();
  const pendingData = [];
  const decoder = new StringDecoder('utf8');
  let pendingExit;
  const emitData = (text) => {
    if (!text) {
      return;
    }
    if (dataListeners.size === 0) {
      pendingData.push(text);
    } else {
      for (const listener of dataListeners) {
        listener(text);
      }
    }
  };
  const emitExit = (message) => {
    emitData(decoder.end());
    if (exitListeners.size === 0) {
      pendingExit = message;
    } else {
      for (const listener of exitListeners) {
        listener(message);
      }
    }
  };
  return {
    emitData,
    emitExit,
    emitBytes(bytes) {
      const text = decoder.write(bytes);
      onOutputBytes?.(bytes);
      emitData(text);
    },
    onData(listener) {
      dataListeners.add(listener);
      for (const data of pendingData.splice(0)) {
        listener(data);
      }
      return { dispose: () => dataListeners.delete(listener) };
    },
    onExit(listener) {
      exitListeners.add(listener);
      if (pendingExit) {
        listener(pendingExit);
        pendingExit = undefined;
      }
      return { dispose: () => exitListeners.delete(listener) };
    },
  };
};

const spawnBunTerminal = (
  file,
  args,
  { cwd, env, name, cols, rows },
  onOutputBytes
) => {
  const { emitBytes, emitExit, onData, onExit } =
    createPtyEvents(onOutputBytes);
  const { promise: eof, resolve: endOutput } = Promise.withResolvers();
  let childExited = false;
  let forceClose = false;
  const closeOutput = (terminal) => {
    terminal.close();
    endOutput();
  };
  const proc = globalThis.Bun.spawn([file, ...args], {
    cwd,
    env,
    terminal: {
      name,
      cols,
      rows,
      data(_terminal, bytes) {
        emitBytes(
          Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        );
      },
      exit() {
        // Linux reports EIO when the last slave closes. This callback only
        // marks the end of PTY output; the child supplies the exit status.
        endOutput();
      },
    },
    onExit(child, exitCode, signal, error) {
      childExited = true;
      if (forceClose) {
        closeOutput(child.terminal);
      } else {
        // Bun unreferences the master after child exit. Keep draining if a
        // descendant still has the slave open.
        child.terminal.ref();
      }
      void eof.then(() => {
        child.terminal.close();
        emitExit({
          exitCode: exitCode ?? (error ? 1 : 0),
          signal:
            typeof signal === 'number'
              ? signal
              : (constants.signals[signal] ?? 0),
          error,
        });
      });
    },
  });
  const { terminal } = proc;
  return {
    get pid() {
      return proc.pid;
    },
    onData,
    onExit,
    write: (data) => terminal.write(data),
    writeBytes: (bytes) => terminal.write(bytes),
    resize: (width, height) => terminal.resize(width, height),
    kill(signal = 'SIGTERM') {
      if (signal === 'SIGKILL') {
        // Explicit forced shutdown also releases a slave left open by a
        // descendant. Bun drains available bytes before delivering onExit.
        forceClose = true;
        if (childExited) {
          closeOutput(terminal);
        }
      }
      if (!childExited) {
        proc.kill(signal);
      }
    },
  };
};

const spawnHelperTerminal = async (
  file,
  args,
  options,
  {
    hostPath: hostPathOverride,
    nodeBinary: nodeBinaryOverride,
    spawn: spawnOverride,
    onOutputBytes,
  }
) => {
  const [{ spawn }, { dirname }, { fileURLToPath }] = await Promise.all([
    import('node:child_process'),
    import('node:path'),
    import('node:url'),
  ]);
  const hostPath =
    hostPathOverride ??
    fileURLToPath(new URL('./terminal-pty-host.mjs', import.meta.url));
  const nodeBinary =
    nodeBinaryOverride ?? process.env.COMMAND_STREAM_NODE_BINARY ?? 'node';
  const host = (spawnOverride ?? spawn)(nodeBinary, [hostPath], {
    cwd: dirname(hostPath),
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const { emitBytes, emitData, emitExit, onData, onExit } =
    createPtyEvents(onOutputBytes);
  let hostErrors = '';
  let exited = false;
  let terminalExitReceived = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const send = (message) => {
    host.stdin.write(`${JSON.stringify(message)}\n`);
  };
  parseMessages(host.stdout, (message) => {
    if (message.type === 'data') {
      if (message.dataBase64 === undefined) {
        onOutputBytes?.(Buffer.from(message.data, 'utf8'));
        emitData(message.data);
      } else {
        emitBytes(Buffer.from(message.dataBase64, 'base64'));
      }
    } else if (message.type === 'exit') {
      terminalExitReceived = true;
      emitExit(message);
    } else if (message.type === 'ready') {
      resolveReady(message.pid);
    }
  });
  host.stderr.setEncoding('utf8');
  host.stderr.on('data', (chunk) => {
    hostErrors += chunk;
  });
  host.on('error', (error) => {
    if (!exited) {
      exited = true;
      rejectReady(error);
      emitExit({ exitCode: 1, signal: 0, error });
    }
  });
  watchHostExit(host, (exitCode) => {
    if (!terminalExitReceived && !exited) {
      exited = true;
      const error = new Error(
        `PTY host exited with code ${exitCode}: ${hostErrors.trim()}`
      );
      rejectReady(error);
      emitExit({ exitCode: exitCode ?? 1, signal: 0, error });
    }
  });

  send({
    type: 'spawn',
    file,
    args,
    options,
    rawOutput: Boolean(onOutputBytes),
  });
  const pid = await ready;
  return {
    get pid() {
      return pid;
    },
    onData,
    onExit,
    write(data) {
      send({ type: 'input', data });
    },
    writeBytes(data) {
      send({ type: 'input', dataBase64: Buffer.from(data).toString('base64') });
    },
    resize(cols, rows) {
      send({ type: 'resize', cols, rows });
    },
    kill(signal = 'SIGTERM') {
      send({ type: 'kill', signal });
    },
  };
};

export const spawnTerminalPty = async (file, args, options, backend = {}) => {
  if (
    process.platform !== 'win32' &&
    typeof globalThis.Bun?.Terminal === 'function' &&
    backend.hostPath === undefined &&
    backend.nodeBinary === undefined &&
    backend.spawn === undefined
  ) {
    return spawnBunTerminal(file, args, options, backend.onOutputBytes);
  }
  return await spawnHelperTerminal(file, args, options, backend);
};
