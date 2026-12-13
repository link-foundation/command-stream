import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

import {
  prepareSpawnHelper,
  stopTerminal,
} from './terminal-pty-host-platform.mjs';

const require = createRequire(import.meta.url);
let ptyModule;
try {
  ptyModule = require('node-pty');
} catch (error) {
  console.error(
    'command-stream: PTY support is unavailable. Install node-pty with ' +
      'lifecycle scripts enabled and a native build toolchain (Python, make, ' +
      'and a C/C++ compiler), then run npm rebuild node-pty.\n' +
      `Original error: ${error.message}`
  );
  process.exit(1);
}

if (process.platform === 'darwin') {
  // Match the binding selected by node-pty, including locally built binaries.
  const native = require('node-pty/lib/utils.js').loadNativeModule('pty');
  const helper = resolve(
    dirname(require.resolve('node-pty')),
    native.dir,
    'spawn-helper'
  )
    .replace('app.asar', 'app.asar.unpacked')
    .replace('node_modules.asar', 'node_modules.asar.unpacked');
  prepareSpawnHelper(helper);
}

const send = (message, callback) => {
  process.stdout.write(`${JSON.stringify(message)}\n`, callback);
};

let terminal;
const messages = createInterface({ input: process.stdin });

messages.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.type === 'spawn') {
    const options = message.options;
    if (message.rawOutput && process.platform !== 'win32') {
      options.encoding = null;
    }
    terminal = ptyModule.spawn(message.file, message.args, options);
    terminal.onData((data) => {
      if (Buffer.isBuffer(data)) {
        send({ type: 'data', dataBase64: data.toString('base64') });
      } else {
        send({ type: 'data', data });
      }
    });
    terminal.onExit(({ exitCode, signal }) => {
      send({ type: 'exit', exitCode, signal }, () => process.exit(0));
    });
    send({ type: 'ready', pid: terminal.pid });
  } else if (message.type === 'input') {
    terminal.write(
      message.dataBase64 === undefined
        ? message.data
        : Buffer.from(message.dataBase64, 'base64')
    );
  } else if (message.type === 'resize') {
    terminal.resize(message.cols, message.rows);
  } else if (message.type === 'kill') {
    stopTerminal(terminal, message.signal);
  }
});

messages.on('close', () => {
  stopTerminal(terminal);
});
