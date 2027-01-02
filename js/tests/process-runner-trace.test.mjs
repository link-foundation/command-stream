import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Import with tracing already enabled. Initialization is global, so check the
// diagnostic stream from the first command onwards.
const probe = `
  import { command } from 'command-stream/process-runner';
  import { $, create, run } from 'command-stream/core';
  import assert from 'node:assert/strict';

  const env = { TEST_VALUE: 'demo-only' };
  const quiet = { trace: false, env, mirror: false };
  console.error('BEGIN QUIET');
  const runner = command('node', ['-v'], quiet).runner();
  runner.kill();
  const check = command(process.execPath, ['-e',
    'if (process.env.TEST_VALUE !== "demo-" + "only") process.exit(1)']);
  assert.equal((await check.runner(quiet).run()).code, 0);
  assert.equal(check.with(quiet).sync().code, 0);
  assert.equal((await run([process.execPath, '-v'], quiet)).code, 0);
  await $(quiet)\`echo quiet\`.quiet();
  await create(quiet)\`echo quiet | cat\`;
  const stream = command(process.execPath, ['-v'], quiet).stream();
  for await (const chunk of stream) {
    if (chunk.type === 'exit') assert.equal(chunk.code, 0);
  }
  console.error('END QUIET');

  const enabled = check.with({ env }).runner();
  console.error('BEGIN OVERRIDE');
  assert.equal((await enabled.run(quiet)).code, 0);
  console.error('END OVERRIDE');

  const visible = command(process.execPath, ['-v'], quiet).runner({ trace: true });
  const hidden = command(process.execPath, ['-e', 'console.log("quiet-output")'], quiet);
  await Promise.all([hidden.run(), visible.start({ env })]);
  const tag = $({ env, mirror: false });
  const pipe = tag\`echo ok\`.pipe(create({ env, mirror: false })\`cat\`);
  pipe.kill();
`;

for (const runtime of ['node', 'bun']) {
  for (const flag of ['COMMAND_STREAM_TRACE', 'COMMAND_STREAM_VERBOSE']) {
    test(`${runtime} honors trace: false under ${flag} and omits env from enabled traces`, () => {
      const env = { ...process.env };
      delete env.COMMAND_STREAM_TRACE;
      delete env.COMMAND_STREAM_VERBOSE;
      env[flag] = 'true';
      const args = runtime === 'node' ? ['--input-type=module'] : [];
      const { status, stderr, error } = spawnSync(
        runtime,
        [...args, '-e', probe],
        {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env,
          encoding: 'utf8',
          timeout: 8000,
        }
      );
      expect(error).toBeUndefined();
      expect(status, stderr).toBe(0);
      expect(stderr).toContain('BEGIN QUIET\nEND QUIET');
      expect(stderr).toContain('BEGIN OVERRIDE\nEND OVERRIDE');
      expect(stderr).not.toContain('demo-only');
      expect(stderr).not.toContain('quiet-output');
      expect(stderr).toContain('[CommandBuilder] runner()');
      expect(stderr).toContain('[ProcessRunner] constructor ENTER');
      expect(stderr).toContain('[ProcessRunner] start ENTER');
    }, 10000);
  }
}
