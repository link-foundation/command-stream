import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { ProcessRunner } from '../../js/src/$.mjs';

const file = fileURLToPath(
  new URL('../../js/tests/fixtures/argprint.cmd', import.meta.url)
);
const args = ['--install-extension', 'publisher.extension'];

async function observe(label, child) {
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => {
    stdout += data;
  });
  child.stderr.on('data', (data) => {
    stderr += data;
  });
  child.stdin.end();
  const [code, signal] = await once(child, 'close');
  console.log(JSON.stringify({ label, code, signal, stdout, stderr }));
}

if (process.platform !== 'win32') {
  throw new Error('Run this probe on Windows');
}

for (const detached of [false, true]) {
  for (const windowsHide of [false, true]) {
    await observe(
      JSON.stringify({ detached, windowsHide }),
      spawn(file, args, { shell: true, detached, windowsHide })
    );
  }
}

const comspec = process.env.ComSpec || 'cmd.exe';
const shellCommand = `"${file}" ${args.join(' ')}`;
for (const command of [
  'echo sentinel',
  shellCommand,
  `echo sentinel & ${shellCommand}`,
  `(${shellCommand}) 1>&1 2>&2`,
]) {
  const argv = [comspec, '/d', '/s', '/c', `"${command}"`];
  await observe(
    command,
    spawn(argv[0], argv.slice(1), {
      detached: true,
      windowsVerbatimArguments: true,
    })
  );
  if (typeof Bun !== 'undefined') {
    const child = Bun.spawn(argv, {
      detached: true,
      windowsVerbatimArguments: true,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    console.log(
      JSON.stringify({ label: `Bun ${command}`, code, stdout, stderr })
    );
  }
}

process.env.COMMAND_STREAM_TRACE = 'true';
const runner = new ProcessRunner(
  { mode: 'shell', file, args },
  { mirror: false, stdin: 'ignore' }
);
const result = await runner;
console.log(
  JSON.stringify({
    label: 'ProcessRunner',
    code: result.code,
    stdout: result.stdout?.toString(),
    stderr: result.stderr?.toString(),
  })
);
