import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sh } from '../src/core.mjs';
import { command, ProcessRunner } from '../src/process-runner.mjs';

function run(source, options) {
  return command(process.execPath, ['-e', source], {
    stdin: 'ignore',
    ...options,
  }).runner();
}

// Reproduce #276 with a few bytes, without allocating a huge string. Only
// intercept this fixture's capture buffer and always restore the method.
async function failCapture(callback) {
  const concat = Buffer.concat;
  Buffer.concat = function (chunks, ...args) {
    if (chunks[0]?.toString() === 'stream-test') {
      throw Object.assign(new Error('simulated oversized capture'), {
        code: 'ERR_STRING_TOO_LONG',
      });
    }
    return concat.call(this, chunks, ...args);
  };
  try {
    await callback();
  } finally {
    Buffer.concat = concat;
  }
}

async function collect(runner, chunks) {
  for await (const chunk of runner.stream()) {
    chunks.push(chunk);
  }
}

for (const [stream, code, options] of [
  ['stdout', 0, {}],
  ['stderr', 7, { capture: true }],
]) {
  test(`failed ${stream} capture preserves child exit ${code}`, async () => {
    await failCapture(async () => {
      const other = stream === 'stdout' ? 'stderr' : 'stdout';
      const runner = run(
        `process.${stream}.write('stream-test'); process.${other}.write('ok'); process.exitCode = ${code}`,
        options
      );
      const exits = [];
      runner.on('exit', (status, signal) =>
        exits.push({ code: status, signal })
      );
      const chunks = [];
      const iteration = collect(runner, chunks);
      const awaited = code ? runner.catch((error) => error) : null;
      let failure;
      await assert.rejects(iteration, (error) => {
        failure = error;
        return error.code === 'ERR_STRING_TOO_LONG';
      });
      assert.equal(failure.stream, stream);
      assert.equal(failure.result, runner.result);
      assert.equal(failure.exitCode, code);
      assert.equal(runner.result.code, code);
      assert.equal(runner.result.signal, null);
      assert.equal(runner.result[stream], undefined);
      assert.equal(runner.result[other], 'ok');
      assert.equal(runner.result.captureStatus[stream], 'failed');
      assert.deepEqual(exits, [{ code, signal: null }]);
      assert.equal(
        chunks.some((chunk) => chunk.type === 'exit'),
        false
      );
      assert.equal(
        chunks.find((chunk) => chunk.type === stream).data.toString(),
        'stream-test'
      );
      if (awaited) {
        assert.equal(await awaited, failure);
      }
      // Let an unhandled internal rejection reach the test harness first.
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(await runner.waitForExit(), { code, signal: null });
    });
  });
}

test('stream-only operation does not concatenate captured output', async () => {
  await failCapture(async () => {
    const runner = run("process.stdout.write('stream-test')", {
      capture: false,
    });
    const chunks = [];
    await collect(runner, chunks);
    assert.deepEqual(
      chunks.map((c) => c.type),
      ['stdout', 'exit']
    );
    assert.equal(chunks[1].code, 0);
    assert.equal((await runner).stdout, undefined);
  });
});

test('limits are independent byte ceilings and preserve the full live stream', async () => {
  const runner = run(
    "process.stdout.write('éabc'); process.stderr.write('xyz'); process.exitCode = 9",
    { captureLimit: 3, stdin: 'input' }
  );
  const chunks = [];
  await collect(runner, chunks);
  const result = await runner;
  assert.equal(result.code, 9);
  assert.equal(await result.text(), 'éa');
  assert.equal(String(result.stderr), 'xyz');
  assert.equal(String(result.stdin), 'inp');
  assert.deepEqual(result.captureStatus, {
    stdout: 'truncated',
    stderr: 'complete',
    stdin: 'truncated',
  });
  assert.equal(chunks.find((c) => c.type === 'stdout').data.toString(), 'éabc');
  assert.deepEqual(chunks.at(-1).captureStatus, result.captureStatus);
  assert.equal(Buffer.concat(runner.outChunks).length, 3);
});

test('zero ceiling, split UTF-8 and invalid limits', async () => {
  for (const captureLimit of [0, 1]) {
    const result = await run("process.stderr.write('é')").start({
      captureLimit,
    });
    assert.equal(String(result.stderr), '');
    assert.equal(result.captureStatus.stderr, 'truncated');
    assert.equal(result.captureStatus.stdout, 'complete');
  }
  for (const captureLimit of [-1, NaN, Infinity, 0.5, '1']) {
    assert.throws(() => run('', { captureLimit }), /captureLimit/);
  }
});

for (const mode of ['abort', 'return']) {
  test(`${mode} releases the iterator during capture`, async () => {
    const controller = new AbortController();
    const runner = run(
      "process.stdout.write('stream-test'); setTimeout(() => {}, 3000)",
      { signal: controller.signal, captureLimit: 2 }
    );
    const stream = runner.stream();
    assert.equal((await stream.next()).value.type, 'stdout');
    if (mode === 'abort') {
      controller.abort();
      assert.equal((await stream.next()).value.type, 'exit');
    } else {
      await stream.return();
    }
    assert.equal((await stream.next()).done, true);
    assert.equal((await runner).signal, 'SIGTERM');
    assert.equal(runner.result.stdout, 'st');
    assert.equal(runner.result.captureStatus.stdout, 'incomplete');
    await runner.waitForExit();
  });
}

test(
  'bounded capture also applies to shell pipelines and sequences',
  { skip: process.platform === 'win32' },
  async () => {
    for (const text of ['printf abc | cat', 'printf ab; printf cd']) {
      const runner = new ProcessRunner(
        { mode: 'shell', command: text },
        { mirror: false, captureLimit: 2, stdin: 'ignore' }
      );
      const result = await runner;
      assert.equal(await result.text(), 'ab');
      assert.equal(result.captureStatus.stdout, 'truncated');
    }
  }
);

test(
  'capture failure preserves a terminating signal',
  { skip: process.platform === 'win32' },
  async () => {
    await failCapture(async () => {
      const runner = run(
        "process.stdout.write('stream-test', () => process.kill(process.pid, 'SIGTERM'))"
      );
      await assert.rejects(collect(runner, []), {
        name: 'CaptureError',
        code: 'ERR_STRING_TOO_LONG',
      });
      assert.equal(runner.result.signal, 'SIGTERM');
      assert.equal(runner.result.code, 143);
      assert.equal((await runner.waitForExit()).signal, 'SIGTERM');
    });
  }
);

test('a bounded result never shortens the input of a programmatic pipe', async () => {
  const source = run("process.stdout.write('abcdef')", { captureLimit: 2 });
  const destination = run(
    "let n=0;process.stdin.on('data',b=>n+=b.length).on('end',()=>console.log(n))"
  );
  const result = await source.pipe(destination);
  assert.equal(String(result.stdout), '6\n');
  assert.equal(source.result.stdout, 'ab');
});

test('ignored output cannot be reported as complete', async () => {
  const result = await run("process.stdout.write('discarded')", {
    stdout: 'ignore',
    captureLimit: 2,
  });
  assert.equal(result.captureStatus.stdout, 'incomplete');
  assert.equal(result.captureStatus.stderr, 'complete');
});

test(
  'a pipeline inside a sequence does not finalize capture or exit early',
  { skip: process.platform === 'win32' },
  async () => {
    const runner = new ProcessRunner(
      {
        mode: 'shell',
        command: 'printf ab; printf cd | cat; printf ef; exit 7',
      },
      { mirror: false, captureLimit: 5, stdin: 'ignore' }
    );
    const chunks = [];
    await collect(runner, chunks);
    const result = await runner;
    assert.equal(result.code, 7);
    assert.equal(await result.text(), 'abcde');
    assert.equal(result.captureStatus.stdout, 'truncated');
    assert.deepEqual(
      chunks.filter((c) => c.type === 'exit').map((c) => c.code),
      [7]
    );
    assert.equal(
      chunks
        .filter((c) => c.type === 'stdout')
        .map((c) => c.data)
        .join(''),
      'abcdef'
    );
  }
);

// #279: the parser runs printf and sleep separately. A redirect instead
// sends the entire command to the system shell and its two output pumps.
for (const [commandLine, stdout, stderr, captureLimit] of [
  ['printf logged-response; sleep 3; printf late', 'logged-response', ''],
  [
    'printf early; printf diagnostic >&2; sleep 3; printf late',
    'early',
    'diagnostic',
  ],
  ['printf éabc; printf warning >&2; sleep 3; printf late', 'éa', 'war', 3],
  ['printf abc; printf def | cat; sleep 3; printf late', 'abcd', '', 4],
]) {
  test(
    `sh retains output before timeout: ${commandLine}`,
    { skip: process.platform === 'win32', timeout: 5000 },
    async () => {
      const result = await sh(commandLine, {
        mirror: false,
        stdin: 'ignore',
        timeout: 500,
        captureLimit,
      });
      assert.equal(result.timedOut, true);
      assert.equal(result.signal, 'SIGTERM');
      assert.equal(result.code, 143);
      assert.equal(result.exitCode, 143);
      assert.equal(String(result.stdout), stdout);
      assert.equal(await result.text(), stdout);
      assert.equal(String(result.stderr), stderr);
      if (captureLimit !== undefined) {
        assert.equal(result.captureStatus.stdout, 'incomplete');
      }
    }
  );
}

test('cancellation respects disabled and zero-byte capture', async () => {
  for (const capture of [false, true]) {
    const runner = run(
      "process.stderr.write('warning'); setTimeout(() => {}, 3000)",
      {
        capture,
        captureLimit: 0,
      }
    );
    const stream = runner.stream();
    assert.equal((await stream.next()).value.type, 'stderr');
    runner.kill('SIGINT');
    const result = await runner;
    assert.equal(result.signal, 'SIGINT');
    assert.equal(result.timedOut, false);
    assert.equal(result.stdout?.toString(), capture ? '' : undefined);
    assert.equal(result.stderr?.toString(), capture ? '' : undefined);
    await stream.return();
    await runner.waitForExit();
  }
});

test('a failed capture rejects the await without throwing from kill', async () => {
  await failCapture(async () => {
    const runner = run(
      "process.stdout.write('stream-test'); setTimeout(() => {}, 3000)",
      { captureLimit: 20 }
    );
    const stream = runner.stream();
    assert.equal((await stream.next()).value.type, 'stdout');
    runner.kill();
    await assert.rejects(stream.next(), { name: 'CaptureError' });
    await assert.rejects(runner.start(), {
      name: 'CaptureError',
      exitCode: 143,
    });
    assert.equal(runner.result.captureStatus.stdout, 'failed');
    assert.equal(runner.result.signal, 'SIGTERM');
    await runner.waitForExit();
  });
});

for (const [commandLine, expected, stdin = 'ignore'] of [
  ['echo ready', 'ready\n'],
  ['head -n 2', '1\n', '1\n2\n'],
  ['echo first; printf second', 'first\nsecond'],
  ['echo first; printf second | /bin/cat', 'first\nsecond'],
]) {
  test(
    `kill during live output retains the active step: ${commandLine}`,
    { skip: process.platform === 'win32' && commandLine.includes('printf') },
    async () => {
      const runner = new ProcessRunner(
        { mode: 'shell', command: commandLine },
        {
          mirror: false,
          stdin,
        }
      );
      runner.on('stdout', (chunk) => {
        if (chunk.toString() !== 'first\n') {
          runner.kill();
        }
      });
      const result = await runner;
      assert.equal(result.signal, 'SIGTERM');
      assert.equal(await result.text(), expected);
      await runner.waitForExit();
    }
  );
}

test(
  'a timed-out pipe keeps destination output and diagnostics from both sides',
  { timeout: 5000 },
  async () => {
    const source = run(
      "process.stdout.write('input'); process.stderr.write('one')"
    );
    const destination = run(
      "process.stdout.write('output'); process.stderr.write('two'); setTimeout(() => {}, 3000)"
    );
    const pipe = source.pipe(destination);
    const result = await pipe.start({ timeout: 1000 });
    assert.equal(result.timedOut, true);
    assert.equal(await result.text(), 'output');
    assert.equal(String(result.stderr), 'onetwo');
    await pipe.waitForExit();
  }
);
