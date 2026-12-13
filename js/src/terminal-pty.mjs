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

export const spawnTerminalPty = async (
  file,
  args,
  options,
  {
    hostPath: hostPathOverride,
    nodeBinary: nodeBinaryOverride,
    spawn: spawnOverride,
    onOutputBytes,
  } = {}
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
  const dataListeners = new Set();
  const exitListeners = new Set();
  const pendingData = [];
  const decoder = onOutputBytes ? new StringDecoder('utf8') : undefined;
  let pendingExit;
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
    emitData(decoder?.end());
    if (exitListeners.size === 0) {
      pendingExit = message;
    } else {
      for (const listener of exitListeners) {
        listener(message);
      }
    }
  };
  parseMessages(host.stdout, (message) => {
    if (message.type === 'data') {
      const bytes =
        message.dataBase64 === undefined
          ? undefined
          : Buffer.from(message.dataBase64, 'base64');
      const text = bytes ? decoder.write(bytes) : message.data;
      onOutputBytes?.(bytes ?? Buffer.from(text, 'utf8'));
      emitData(text);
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
