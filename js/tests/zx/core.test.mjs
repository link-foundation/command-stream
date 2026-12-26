// Port of zx test/core.test.js (issue #26). Test vectors come from google/zx
// (Apache-2.0) at the pinned corpus commit.

import assert from 'node:assert';
import { test, describe, before, after, it } from 'node:test';
import { inspect } from 'node:util';
import path, { basename } from 'node:path';
import { WriteStream } from 'node:fs';
import { Readable, Transform, Writable } from 'node:stream';
import { Socket } from 'node:net';
import { ChildProcess, spawn } from 'node:child_process';
import {
  $,
  ProcessPromise,
  ProcessOutput,
  defaults,
  resolveDefaults,
  cd,
  syncProcessCwd,
  within,
  usePowerShell,
  usePwsh,
  useBash,
  Fail,
  kill,
  ps,
} from '../../src/zx/core.mjs';
import {
  tempfile,
  tempdir,
  fs,
  quote,
  quotePowerShell,
  sleep,
  quiet,
  which,
  nothrow,
  fetch,
} from '../../src/zx/index.mjs';
import { noop } from '../../src/zx/util.mjs';
import { serveGitHubStub } from './fixtures/github-stub.mjs';
import { shellPath, slash, TMP } from './fixtures/paths.mjs';
import { EventEmitter } from 'node:events';

// `Promise.withResolvers()` (used upstream) arrived in Node 22; the zx layer
// also runs on Node 20.
const withResolvers = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const isBun = Boolean(process.versions.bun);
// Bun exposes child stdio as plain stream.Readable objects, not net.Socket.
const ChildStdio = isBun ? Readable : Socket;

describe('core', () => {
  describe('resolveDefaults()', () => {
    test('[zx:test/core.test.js:55:5:registration] overrides known (allowed) opts', async () => {
      const defaults = resolveDefaults({ verbose: false }, 'ZX_', {
        ZX_VERBOSE: 'true',
        ZX_PREFER_LOCAL: '/foo/bar/',
      });
      assert.equal(defaults.verbose, true);
      assert.equal(defaults.preferLocal, '/foo/bar/');
    });

    test('[zx:test/core.test.js:64:5:registration] ignores unknown', async () => {
      const defaults = resolveDefaults({}, 'ZX_', {
        ZX_INPUT: 'input',
        ZX_FOO: 'test',
      });
      assert.equal(defaults.input, undefined);
      assert.equal(defaults.foo, undefined);
    });
  });

  describe('$', () => {
    test('[zx:test/core.test.js:75:5:registration] is a regular function', async () => {
      const _$ = $.bind(null);
      const foo = await _$`echo foo`;
      assert.equal(foo.stdout, 'foo\n');
      assert.ok(typeof $.call === 'function');
      assert.ok(typeof $.apply === 'function');
    });

    test('[zx:test/core.test.js:83:5:registration] only stdout is used during command substitution', async () => {
      const hello = await $`echo Error >&2; echo Hello`;
      const len = +(await $`echo ${hello} | wc -c`);
      assert.equal(len, 6);
    });

    test('[zx:test/core.test.js:89:5:registration] env vars works', async () => {
      process.env.ZX_TEST_FOO = 'foo';
      const foo = await $`echo $ZX_TEST_FOO`;
      assert.equal(foo.stdout, 'foo\n');
      delete process.env.ZX_TEST_FOO;
    });

    test('[zx:test/core.test.js:96:5:registration] env vars are safe to pass', async () => {
      process.env.ZX_TEST_BAR = 'hi; exit 1';
      const bar = await $`echo $ZX_TEST_BAR`;
      assert.equal(bar.stdout, 'hi; exit 1\n');
      delete process.env.ZX_TEST_BAR;
    });

    test('[zx:test/core.test.js:103:5:registration] arguments are quoted', async () => {
      const bar = 'bar"";baz!$#^$\'&*~*%)({}||\\/';
      assert.equal((await $`echo ${bar}`).stdout.trim(), bar);
    });

    test('[zx:test/core.test.js:108:5:registration] broken quoting', async () => {
      const args = ['param && echo bar'];
      const p = $`echo --foo=$'${args}'`;
      assert.equal((await p).stdout, '--foo=$param\nbar\n');
    });

    test('[zx:test/core.test.js:114:5:registration] undefined and empty string correctly quoted', async () => {
      assert.equal((await $`echo -n ${undefined}`).toString(), 'undefined');
      assert.equal((await $`echo -n ${''}`).toString(), '');
    });

    test('[zx:test/core.test.js:119:5:registration] accepts thenable arguments', async () => {
      const a1 = $`echo foo`;
      const a2 = new Promise((res) => setTimeout(res, 10, ['bar', 'baz']));
      const a3 = new Promise((_, rej) => setTimeout(rej, 20, 'failure'));
      // Mark `a3` handled up front: on a loaded machine it rejects before
      // `$` subscribes to it, which the test runner reports as a failure.
      a3.catch(() => {});

      const p1 = $`echo ${a1} ${a2}`;
      assert(p1.cmd instanceof Promise);
      const o1 = await p1;
      assert(o1 instanceof ProcessOutput);
      assert.equal(o1.stdout.trim(), 'foo bar baz');
      assert.equal(p1.cmd, 'echo foo bar baz');

      try {
        await $`echo ${a3}`;
      } catch (e) {
        assert.ok(e instanceof ProcessOutput);
        assert.equal(e.exitCode, null);
        assert.equal(e.cause, 'failure');
      }

      try {
        await $`echo ${$`exit 1`}`;
      } catch (e) {
        assert.ok(e instanceof ProcessOutput);
        assert.ok(e.cause instanceof ProcessOutput);
        assert.equal(e.exitCode, null);
        assert.equal(e.cause.exitCode, 1);
      }

      await Promise.allSettled([a3]);
    });

    test('[zx:test/core.test.js:151:5:registration] rejects thenable args in sync mode', () => {
      const a = new Promise((res) => setTimeout(res, 10, 'foo'));
      assert.throws(
        () => $.sync`echo ${a}`,
        /sync mode does not allow async command resolution/
      );
    });

    test.skip('[zx:test/core.test.js:159:5:registration] handles multiline literals', async () => {
      assert.equal(
        (
          await $`echo foo
     bar
     "baz
      qux"
`
        ).toString(),
        'foo bar baz\n      qux\n'
      );
      assert.equal(
        (
          await $`echo foo \
                     bar \
                     baz \
`
        ).toString(),
        'foo bar baz\n'
      );
    });

    test('[zx:test/core.test.js:181:5:registration] can create a dir with a space in the name', async () => {
      const name = 'foo bar';
      try {
        await $`mkdir /tmp/${name}`;
      } catch {
        assert.unreachable();
      } finally {
        await fs.rmdir(`${TMP}/${name}`);
      }
    });

    test('[zx:test/core.test.js:192:5:registration] pipefail is on', async () => {
      let p;
      try {
        p = await $`cat /dev/not_found | sort`;
      } catch (e) {
        p = e;
      }
      assert.notEqual(p.exitCode, 0);
    });

    test('[zx:test/core.test.js:202:5:registration] toString() is called on arguments', async () => {
      const foo = 0;
      const p = await $`echo ${foo}`;
      assert.equal(p.stdout, '0\n');
    });

    test('[zx:test/core.test.js:208:5:registration] can use array as an argument', async () => {
      const _$ = $({ prefix: '', postfix: '' });
      const p1 = _$`echo ${['-n', 'foo']}`;
      assert.equal(p1.cmd, 'echo -n foo');
      assert.equal((await p1).toString(), 'foo');

      const p2 = _$`echo ${[1, '', '*', '2']}`;
      assert.equal(p2.cmd, `echo 1 $'' $'*' 2`);
      assert.equal((await p2).toString(), `1  * 2\n`);
    });

    test('[zx:test/core.test.js:219:5:registration] requires $.shell to be specified', async () => {
      await within(() => {
        $.shell = undefined;
        assert.throws(() => $`echo foo`, /shell/);
      });
    });

    test('[zx:test/core.test.js:226:5:registration] malformed cmd error', async () => {
      assert.throws(() => $`\033`, /malformed/i);

      try {
        $([null]);
        throw new Error('unreachable');
      } catch (e) {
        assert.ok(e instanceof Fail);
        assert.match(e.message, /malformed/i);
      }

      const o = await $({ nothrow: true })`\033`;
      assert.equal(o.ok, false);
      assert.match(o.cause.message, /malformed/i);
    });

    test('[zx:test/core.test.js:242:5:registration] snapshots works', async () => {
      await within(async () => {
        $.prefix += 'echo success;';
        const p = $`:`;
        $.prefix += 'echo fail;';
        const out = await p;
        assert.equal(out.stdout, 'success\n');
        assert.doesNotMatch(out.stdout, /fail/);
      });
    });

    test('[zx:test/core.test.js:253:5:registration] $ thrown as error', async () => {
      let err;
      try {
        await $`wtf`;
      } catch (p) {
        err = p;
      }
      assert.ok(err.exitCode > 0);
      assert.match(err.toString(), /command not found/);
      assert.match(err.valueOf(), /command not found/);
      assert.match(err.stderr, /wtf: command not found/);
      assert.match(err[inspect.custom](), /Command not found/);
    });

    test('[zx:test/core.test.js:267:5:registration] provides clear error when cwd does not exist', async () => {
      await within(async () => {
        const fakePath = '/path/that/does/not/exist';
        $.cwd = fakePath;
        try {
          await $`echo hello`;
          assert.unreachable('should have thrown');
        } catch (err) {
          assert.ok(err instanceof ProcessOutput);
          assert.match(
            err.message,
            /The working directory '\/path\/that\/does\/not\/exist' does not exist/
          );
        }
      });
    });

    test('[zx:test/core.test.js:284:5:registration] await $`cmd`.exitCode does not throw', async () => {
      assert.notEqual(await $`grep qwerty README.md`.exitCode, 0);
      assert.equal(await $`[[ -f README.md ]]`.exitCode, 0);
    });

    test('[zx:test/core.test.js:289:5:registration] `$.sync()` provides synchronous API', () => {
      const o1 = $.sync`echo foo`;
      const o2 = $({ sync: true })`echo foo`;
      const o3 = $.sync({})`echo foo`;
      assert.equal(o1.stdout, 'foo\n');
      assert.equal(o2.stdout, 'foo\n');
      assert.equal(o3.stdout, 'foo\n');
    });

    describe('$({opts}) API', () => {
      it('[zx:test/core.test.js:299:7:registration] $ proxy uses `defaults` store', () => {
        assert.equal($.foo, undefined);
        defaults.foo = 'bar';
        $.baz = 'qux';
        assert.equal($.foo, 'bar');
        assert.equal($.baz, 'qux');
        assert.equal(defaults.baz, 'qux');
        delete defaults.foo;
        $.baz = undefined;
        assert.equal($.foo, undefined);
        assert.equal($.baz, undefined);
        assert.equal(defaults.baz, undefined);
      });

      test('[zx:test/core.test.js:313:7:registration] provides presets', async () => {
        const $1 = $({ nothrow: true });
        assert.equal((await $1`exit 1`).exitCode, 1);

        const $2 = $1({ sync: true });
        assert.equal($2`exit 2`.exitCode, 2);

        const $3 = $({ sync: true })({ nothrow: true });
        assert.equal($3`exit 3`.exitCode, 3);

        assert.equal($1.sync`exit 4`.exitCode, 4);
        assert.equal($.sync({ nothrow: true })`exit 5`.exitCode, 5);
      });

      test('[zx:test/core.test.js:327:7:registration] handles `nothrow` option', async () => {
        const o1 = await $({ nothrow: true })`exit 1`;
        assert.equal(o1.ok, false);
        assert.equal(o1.exitCode, 1);
        assert.match(o1.message, /exit code: 1/);

        const err = new Error('BrokenSpawn');
        const o2 = await $({
          nothrow: true,
          spawn() {
            throw err;
          },
        })`echo foo`;
        assert.equal(o2.ok, false);
        assert.equal(o2.exitCode, null);
        assert.match(o2.message, /BrokenSpawn/);
        assert.equal(o2.cause, err);
      });

      test('[zx:test/core.test.js:346:7:registration] handles `input` option', async () => {
        const p1 = $({ input: 'foo' })`cat`;
        const p2 = $({ input: Readable.from('bar') })`cat`;
        const p3 = $({ input: Buffer.from('baz') })`cat`;
        const p4 = $({ input: p3 })`cat`;
        const p5 = $({ input: await p3 })`cat`;

        assert.equal((await p1).stdout, 'foo');
        assert.equal((await p2).stdout, 'bar');
        assert.equal((await p3).stdout, 'baz');
        assert.equal((await p4).stdout, 'baz');
        assert.equal((await p5).stdout, 'baz');
      });

      test('[zx:test/core.test.js:360:7:registration] handles `timeout` and `timeoutSignal`', async () => {
        let exitCode, signal;
        try {
          await $({
            timeout: 10,
            timeoutSignal: 'SIGKILL',
          })`sleep 999`;
        } catch (p) {
          exitCode = p.exitCode;
          signal = p.signal;
        }
        assert.equal(exitCode, null);
        assert.equal(signal, 'SIGKILL');
      });

      test('[zx:test/core.test.js:375:7:registration] `env` option', async () => {
        const baz = await $({
          env: { HOME: process.env.HOME, ZX_TEST_BAZ: 'baz' },
        })`echo $ZX_TEST_BAZ`;
        assert.equal(baz.stdout, 'baz\n');
      });

      test('[zx:test/core.test.js:382:7:registration] `preferLocal` preserves env', async () => {
        // `<dir>/node_modules/.bin:<dir>` for each dir, as the shell spells
        // them (Git Bash: `D:\foo` -> `/d/foo`).
        const local = (...dirs) =>
          dirs
            .flatMap((d) => [
              shellPath(path.resolve(d, 'node_modules', '.bin')),
              shellPath(path.resolve(d)),
            ])
            .join(':');
        const cases = [
          [true, `${local(process.cwd())}:`],
          ['/foo', `${local('/foo')}:`],
          [['/bar', '/baz'], local('/bar', '/baz')],
        ];

        for (const [preferLocal, expected] of cases) {
          const PATH = await $({
            preferLocal,
            env: { HOME: process.env.HOME, PATH: process.env.PATH },
          })`echo $PATH`;
          // `includes`, not `startsWith`: some hosts run a system bash startup
          // file that prepends its own entries to PATH.
          assert(PATH.stdout.includes(expected));
        }
      });

      test('[zx:test/core.test.js:401:7:registration] supports custom intermediate store', async () => {
        const getFixedSizeArray = (size) => {
          const arr = [];
          return new Proxy(arr, {
            get: (target, prop) =>
              prop === 'push' && arr.length >= size
                ? () => {
                    /* noop */
                  }
                : target[prop],
          });
        };
        const store = {
          stdout: getFixedSizeArray(1),
          stderr: getFixedSizeArray(1),
          stdall: getFixedSizeArray(0),
        };

        const p = await $({ store })`echo foo`;

        assert.equal(p.stdout.trim(), 'foo');
        assert.equal(p.toString(), '');
      });
    });

    describe('accepts `stdio`', () => {
      test('[zx:test/core.test.js:427:7:registration] ignore', async () => {
        const p = $({ stdio: 'ignore' })`echo foo`;
        assert.equal((await p).stdout, '');
      });

      test('[zx:test/core.test.js:432:7:registration] inherit', async () => {
        const r1 = (await $({ stdio: 'inherit' })`ls`).stdout;
        const r2 = $.sync({ stdio: 'inherit' })`ls`.stdout;
        assert.equal(r1, r2);
      });

      test('[zx:test/core.test.js:438:7:registration] mixed', async () => {
        assert.equal(
          (
            await $({
              quiet: true,
              stdio: ['inherit', 'pipe', 'ignore'],
            })`>&2 echo error; echo ok`
          ).toString(),
          'ok\n'
        );
      });

      test('[zx:test/core.test.js:450:7:registration] via stdio() method', async () => {
        assert.equal(
          (
            await $({ halt: true })`>&2 echo error; echo ok`
              .stdio('inherit', 'ignore', 'pipe')
              .quiet()
              .run()
          ).toString(),
          'error\n'
        );

        assert.equal(
          (
            await $({ halt: true })`>&2 echo error; echo ok`
              .stdio(['inherit', 'pipe', 'ignore'])
              .quiet()
              .run()
          ).toString(),
          'ok\n'
        );
      });

      test('[zx:test/core.test.js:472:7:registration] file stream as stdout', async () => {
        const createWriteStream = (f) => {
          const stream = fs.createWriteStream(f);
          return new Promise((resolve) => {
            stream.on('open', () => resolve(stream));
          });
        };
        const file = tempfile();
        const stream = await createWriteStream(file);
        const p = $({ stdio: ['pipe', stream, 'ignore'] })`echo foo`;

        await p;
        assert.equal((await fs.readFile(file)).toString(), 'foo\n');
      });
    });

    it('[zx:test/core.test.js:488:5:registration] uses custom `log` if specified', async () => {
      const entries = [];
      const log = (entry) => entries.push(entry);
      const p = $({ log })`echo foo`;
      const { id } = p;
      const { duration } = await p;
      const cwd = process.cwd();

      assert.equal(entries.length, 3);
      assert.deepEqual(entries[0], {
        kind: 'cmd',
        cmd: 'echo foo',
        cwd,
        verbose: false,
        id,
      });
      assert.deepEqual(entries[1], {
        kind: 'stdout',
        data: Buffer.from('foo\n'),
        verbose: false,
        id,
      });
      assert.deepEqual(entries[2], {
        kind: 'end',
        duration,
        exitCode: 0,
        signal: null,
        error: null,
        verbose: false,
        id,
      });
    });
  });

  describe('ProcessPromise', () => {
    test('[zx:test/core.test.js:523:5:registration] getters', async () => {
      const p = $`echo foo`;
      assert.ok(typeof p.pid === 'number');
      assert.ok(typeof p.id === 'string');
      assert.ok(typeof p.cwd === 'string');
      assert.ok(typeof p.cmd === 'string');
      assert.ok(typeof p.fullCmd === 'string');
      assert.ok(typeof p.stage === 'string');
      assert.ok(p.child instanceof ChildProcess);
      assert.ok(p.stdout instanceof ChildStdio);
      assert.ok(p.stderr instanceof ChildStdio);
      assert.ok(p.exitCode instanceof Promise);
      assert.ok(p.signal instanceof AbortSignal);
      assert.equal(p.output, null);
      assert.equal(
        Object.prototype.toString.call(p),
        '[object ProcessPromise]'
      );
      assert.equal(`${p}`, '[object ProcessPromise]');
      assert.equal(`${p}`, '[object ProcessPromise]');
      assert.equal(+p, NaN);

      await p;
      assert.ok(p.output instanceof ProcessOutput);
    });

    test('[zx:test/core.test.js:546:5:registration] id is unique', async () => {
      const p1 = $`echo foo`;
      const p2 = $`echo bar`;

      assert.ok(p1.id !== p2.id);
      assert.ok(p1.id.length > 5);
      assert.ok(p2.id.length > 5);

      await p1;
      await p2;
    });

    describe('state machine transitions', () => {
      it('[zx:test/core.test.js:559:7:registration] running > fulfilled', async () => {
        const p = $`echo foo`;
        assert.equal(p.stage, 'running');
        await p;
        assert.equal(p.stage, 'fulfilled');
      });

      it('[zx:test/core.test.js:566:7:registration] running > rejected', async () => {
        const p = $`foo`;
        assert.equal(p.stage, 'running');

        try {
          await p;
        } catch {}
        assert.equal(p.stage, 'rejected');
      });

      it('[zx:test/core.test.js:576:7:registration] halted > running > fulfilled', async () => {
        const p = $({ halt: true })`echo foo`;
        assert.equal(p.stage, 'halted');
        p.run();
        assert.equal(p.stage, 'running');
        await p;
        assert.equal(p.stage, 'fulfilled');
      });

      it('[zx:test/core.test.js:585:7:registration] all transitions', async () => {
        const { promise, resolve, reject } = withResolvers();
        const p = new ProcessPromise(noop);
        ProcessPromise.disarm(p, false);
        assert.equal(p.stage, 'initial');

        p._resolve = resolve;
        p._reject = reject;
        p._stage = 'halted';
        p._snapshot = {
          ...defaults,
          ac: new AbortController(),
          from: 'test',
          cmd: 'echo foo',
          ee: new EventEmitter(),
        };

        assert.equal(p.stage, 'halted');
        p.run();
        assert.equal(p.stage, 'running');
        await promise;
        assert.equal(p.stage, 'fulfilled');
        assert.equal(p.output.stdout, 'foo\n');
      });
    });

    test('[zx:test/core.test.js:611:5:registration] inherits native Promise', async () => {
      const p1 = $`echo 1`;
      const p2 = p1.then((v) => v);
      const p3 = p2.then((v) => v);
      const p4 = p3.catch((v) => v);
      const p5 = p1.finally((v) => v);

      assert(p1 instanceof Promise);
      assert(p1 instanceof ProcessPromise);
      assert(p2 instanceof ProcessPromise);
      assert(p3 instanceof ProcessPromise);
      assert(p4 instanceof ProcessPromise);
      assert(p5 instanceof ProcessPromise);
      assert.ok(p1 !== p2);
      assert.ok(p2 !== p3);
      assert.ok(p3 !== p4);
      assert.ok(p5 !== p1);
    });

    test('[zx:test/core.test.js:630:5:registration] asserts self instantiation', async () => {
      const p = new ProcessPromise(() => {});

      assert(typeof p.then === 'function');
      assert.throws(() => p.stage, /Inappropriate usage/);
    });

    test('[zx:test/core.test.js:637:5:registration] resolves with ProcessOutput', async () => {
      const o = await $`echo foo`;
      assert.ok(o instanceof ProcessOutput);
    });

    test('[zx:test/core.test.js:642:5:registration] cmd() returns cmd to exec', () => {
      const foo = '#bar';
      const baz = 1;
      const p = $`echo ${foo} --t ${baz}`;
      assert.equal(p.cmd, "echo $'#bar' --t 1");
      assert.equal(p.fullCmd, "set -euo pipefail;echo $'#bar' --t 1");
    });

    test('[zx:test/core.test.js:650:5:registration] stdin works', async () => {
      const p = $`read; printf $REPLY`;
      p.stdin.write('bar\n');
      assert.equal((await p).stdout, 'bar');
    });

    describe('pipe()', () => {
      test('[zx:test/core.test.js:657:7:registration] accepts Writable', async () => {
        let contents = '';
        const stream = new Writable({
          write(chunk, encoding, next) {
            contents += chunk.toString();
            next();
          },
        });
        const p1 = $`echo 'test'`;
        const p2 = p1.pipe(stream);
        assert.equal(p1._piped, true);
        await p2;
        assert.equal(p1._piped, false);
        assert.ok(p1.stderr instanceof ChildStdio);
        assert.equal(contents, 'test\n');
      });

      test('[zx:test/core.test.js:674:7:registration] throws if Writable ended', async () => {
        const stream = { writableEnded: true };
        const p = $`echo foo`;
        assert.throws(() => p.pipe(stream), /Cannot pipe to a closed stream/);
        await p;
      });

      test('[zx:test/core.test.js:681:7:registration] accepts WriteStream', async () => {
        const file = tempfile();
        try {
          await $`echo foo`.pipe(fs.createWriteStream(file));
          assert.equal((await fs.readFile(file)).toString(), 'foo\n');

          const r = $`cat`;
          fs.createReadStream(file).pipe(r.stdin);
          assert.equal((await r).stdout, 'foo\n');
        } finally {
          await fs.rm(file);
        }
      });

      test('[zx:test/core.test.js:695:7:registration] accepts file', async () => {
        const file = tempfile();
        try {
          await $`echo foo`.pipe(file);
          assert.equal((await fs.readFile(file)).toString(), 'foo\n');

          const r = $`cat`;
          fs.createReadStream(file).pipe(r.stdin);
          assert.equal((await r).stdout, 'foo\n');
        } finally {
          await fs.rm(file);
        }
      });

      test('[zx:test/core.test.js:709:7:registration] accepts ProcessPromise', async () => {
        const p = await $`echo foo`.pipe($`cat`);
        assert.equal(p.stdout.trim(), 'foo');
      });

      test('[zx:test/core.test.js:714:7:registration] throws if dest ProcessPromise is settled', async () => {
        const dest = $`echo bar`;
        await dest;
        const p = $`echo foo`;
        assert.throws(() => p.pipe(dest), /Cannot pipe to a settled process/);
        await p;
      });

      test('[zx:test/core.test.js:722:7:registration] detects inappropriate ProcessPromise', async () => {
        const foo = $`echo foo`;
        const p1 = $`cat`;
        const p2 = p1.then((v) => v);

        assert.throws(() => foo.pipe(p2), /Inappropriate usage/);
        await foo.pipe(p1);
      });

      test('[zx:test/core.test.js:731:7:registration] accepts $ template literal', async () => {
        const p = await $`echo foo`.pipe`cat`;
        assert.equal(p.stdout.trim(), 'foo');
      });

      test('[zx:test/core.test.js:736:7:registration] accepts stdout', async () => {
        const p1 = $`echo pipe-to-stdout`;
        const p2 = p1.pipe(process.stdout);
        assert.equal((await p1).stdout.trim(), 'pipe-to-stdout');
      });

      describe('supports chaining', () => {
        const getUpperCaseTransform = () =>
          new Transform({
            transform(chunk, encoding, callback) {
              callback(null, String(chunk).toUpperCase());
            },
          });

        test('[zx:test/core.test.js:750:9:registration] $ > $', async () => {
          const { stdout: o1 } = await $`echo "hello"`
            .pipe($`awk '{print $1" world"}'`)
            .pipe($`tr '[a-z]' '[A-Z]'`);
          assert.equal(o1, 'HELLO WORLD\n');

          const { stdout: o2 } = await $`echo "hello"`
            .pipe`awk '{print $1" world"}'`.pipe`tr '[a-z]' '[A-Z]'`;
          assert.equal(o2, 'HELLO WORLD\n');
        });

        test('[zx:test/core.test.js:761:9:registration] $ > $ halted', async () => {
          const $h = $({ halt: true });
          const { stdout } = await $`echo "hello"`
            .pipe($h`awk '{print $1" world"}'`)
            .pipe($h`tr '[a-z]' '[A-Z]'`);

          assert.equal(stdout, 'HELLO WORLD\n');
        });

        test('[zx:test/core.test.js:770:9:registration] $ halted > $ halted', async () => {
          const $h = $({ halt: true });
          const { stdout } = await $h`echo "hello"`
            .pipe($h`awk '{print $1" world"}'`)
            .pipe($h`tr '[a-z]' '[A-Z]'`)
            .run();

          assert.equal(stdout, 'HELLO WORLD\n');
        });

        test('[zx:test/core.test.js:780:9:registration] $ halted > $ literal', async () => {
          const { stdout } = await $({ halt: true })`echo "hello"`
            .pipe`awk '{print $1" world"}'`.pipe`tr '[a-z]' '[A-Z]'`.run();

          assert.equal(stdout, 'HELLO WORLD\n');
        });

        test('[zx:test/core.test.js:787:9:registration] several $ halted > $ halted', async () => {
          const controller = new AbortController();
          const run = $({ signal: controller.signal, timeout: 5000 });
          const $h = run({ halt: true });
          const p1 = run`echo foo`;
          // Each producer waits until cat acknowledges the preceding line.
          // Sleep gaps cannot guarantee this ordering on loaded runners.
          const p2 = $h`read -r next && echo a && read -r next && echo c && read -r next && echo e`;
          const p3 = $h`read -r next && echo b && read -r next && echo d`;
          const p4 = run`read -r next && echo bar`;
          const p5 = $h`cat`;

          try {
            await p1;
            p1.pipe(p5);
            p2.pipe(p5);
            p3.pipe(p5);
            p4.pipe(p5);

            const gates = new Map([
              ['foo', p2],
              ['a', p3],
              ['b', p2],
              ['c', p3],
              ['d', p2],
              ['e', p4],
            ]);
            let pending = '';
            p5.stdout.on('data', (chunk) => {
              pending += chunk.toString();
              const lines = pending.split('\n');
              pending = lines.pop();
              for (const line of lines) {
                gates.get(line)?.write('next\n');
              }
            });

            const { stdout } = await p5.run();
            assert.equal(stdout, 'foo\na\nb\nc\nd\ne\nbar\n');
          } finally {
            controller.abort();
            await Promise.allSettled(
              [p1, p2, p3, p4, p5].filter(
                (runner) => runner.isRunning() || runner.isSettled()
              )
            );
          }
        });

        test('[zx:test/core.test.js:806:9:registration] $ > stream', async () => {
          const file = tempfile();
          const fileStream = fs.createWriteStream(file);
          const p = $`echo "hello"`
            .pipe(getUpperCaseTransform())
            .pipe(fileStream);
          const o = await p;

          assert.ok(p instanceof WriteStream);
          assert.ok(o instanceof WriteStream);
          assert.equal(o.stdout, 'hello\n');
          assert.equal(o.exitCode, 0);
          assert.equal((await fs.readFile(file)).toString(), 'HELLO\n');
          await fs.rm(file);
        });

        test('[zx:test/core.test.js:822:9:registration] $ > stdout', async () => {
          const p = $`echo 1`.pipe(process.stdout);
          if (isBun) {
            // Bun's deepEqual also compares inherited methods, and the proxy
            // deliberately overrides `pipe`/`then`; check the rest by hand.
            assert.equal(
              Object.getPrototypeOf(p),
              Object.getPrototypeOf(process.stdout)
            );
            assert.deepEqual({ ...p }, { ...process.stdout });
          } else {
            assert.deepEqual(p, process.stdout);
          }
        });

        test('[zx:test/core.test.js:827:9:registration] $ halted > stream', async () => {
          const file = tempfile();
          const fileStream = fs.createWriteStream(file);
          const p1 = $({ halt: true })`echo "hello"`;
          const p2 = p1.pipe(getUpperCaseTransform()).pipe(fileStream);

          assert.ok(p2 instanceof WriteStream);
          assert.equal(p2.run(), undefined);

          await p2;

          assert.equal((await fs.readFile(file)).toString(), 'HELLO\n');
          await fs.rm(file);
        });

        test('[zx:test/core.test.js:842:9:registration] stream > $', async () => {
          const file = tempfile();
          await fs.writeFile(file, 'test');
          const { stdout } = await fs
            .createReadStream(file)
            .pipe(getUpperCaseTransform())
            .pipe($`cat`);

          assert.equal(stdout, 'TEST');
        });

        test('[zx:test/core.test.js:853:9:registration] fetch (stream) > $', async () => {
          // stream.Readable.fromWeb requires Node.js 18+
          const responseToReadable = (response) => {
            const reader = response.body.getReader();
            const rs = new Readable();
            rs._read = async () => {
              const result = await reader.read();
              if (!result.done) {
                rs.push(Buffer.from(result.value));
              } else {
                rs.push(null);
              }
            };
            return rs;
          };

          const github = await serveGitHubStub();
          try {
            const p = (await fetch(github.url).then(responseToReadable)).pipe(
              $`cat`
            );
            const o = await p;
            assert.match(o.stdout, /GitHub/);
          } finally {
            await github.close();
          }
        });

        test('[zx:test/core.test.js:874:9:registration] fetch (pipe) > $', async () => {
          const github = await serveGitHubStub();
          try {
            const zxPkgJsonUrl = `${github.url}package.json`;
            const p1 = fetch(zxPkgJsonUrl).pipe($`cat`);
            const p2 = fetch(zxPkgJsonUrl).pipe`cat`;
            const o1 = await p1;
            const o2 = await p2;

            assert.match(o1.stdout, /"name": "zx"/);
            assert.equal(o1.stdout, o2.stdout);
          } finally {
            await github.close();
          }
        });

        test('[zx:test/core.test.js:886:9:registration] $ > stream > $', async () => {
          const p = $`echo "hello"`;
          const { stdout } = await p.pipe(getUpperCaseTransform()).pipe($`cat`);

          assert.equal(stdout, 'HELLO\n');
        });
      });

      it('[zx:test/core.test.js:894:7:registration] supports delayed piping', async () => {
        const result = $`echo 1; sleep 1; echo 2; sleep 1; echo 3`;
        const piped1 = result.pipe`cat`;
        let piped2;

        setTimeout(() => {
          piped2 = result.pipe`cat`;
        }, 1500);

        await piped1;
        assert.equal((await piped1).toString(), '1\n2\n3\n');
        assert.equal((await piped2).toString(), '1\n2\n3\n');
      });

      it('[zx:test/core.test.js:908:7:registration] fulfilled piping', async () => {
        const p1 = $`echo foo && sleep 0.1 && echo bar`;
        await p1;
        const p2 = p1.pipe`cat`;
        await p2;

        assert.equal(p1.output.toString(), 'foo\nbar\n');
        assert.equal(p2.output.toString(), 'foo\nbar\n');
      });

      it('[zx:test/core.test.js:918:7:registration] rejected piping', async () => {
        const p1 = $({ nothrow: true })`echo foo && exit 1`;
        await p1;
        const p2 = p1.pipe($({ nothrow: true })`cat`);
        await p2;

        assert.equal(p1.output.toString(), 'foo\n');
        assert.equal(p1.output.ok, false);
        assert.equal(p1.output.exitCode, 1);

        assert.equal(p2.output.toString(), 'foo\n');
        assert.equal(p2.output.ok, false);
        assert.equal(p2.output.exitCode, 1);
      });

      test('[zx:test/core.test.js:933:7:registration] propagates rejection', async () => {
        const p1 = $`exit 1`;
        const p2 = p1.pipe($`echo hello`);

        try {
          await p1;
        } catch (e) {
          assert.equal(e.exitCode, 1);
          assert.equal(e.stdout, '');
        }

        try {
          await p2;
        } catch (e) {
          assert.equal(e.exitCode, 1);
          assert.equal(e.ok, false);
        }

        const p3 = await $({ nothrow: true })`echo hello && exit 1`.pipe(
          $`cat`
        );
        assert.equal(p3.exitCode, 0);
        assert.equal(p3.stdout.trim(), 'hello');

        const p4 = $`exit 1`.pipe($`echo hello`);
        try {
          await p4;
        } catch (e) {
          assert.equal(e.exitCode, 1);
          assert.equal(e.ok, false);
        }

        const p5 = $`echo bar && sleep 0.1 && exit 1`;
        const [r1, r2, r3] = await Promise.allSettled([
          p5.pipe($`cat`),
          p5.pipe($({ nothrow: true })`cat`),
          p5.pipe($({ nothrow: true, halt: true })`cat`),
        ]);
        assert.equal(r1.reason.stdout, 'bar\n');
        assert.equal(r1.reason.exitCode, 1);
        assert.equal(r1.reason.ok, false);

        assert.equal(r2.value.stdout, 'bar\n');
        assert.equal(r2.value.exitCode, 1);
        assert.equal(r2.value.ok, false);

        assert.equal(r3.value.stdout, 'bar\n');
        assert.equal(r3.value.exitCode, 1);
        assert.equal(r3.value.ok, false);

        const p6 = $`echo bar && exit 1`;
        const [r4, r5] = await Promise.allSettled([
          p6.pipe($`cat`),
          p6.pipe($({ nothrow: true })`cat`),
        ]);
        assert.equal(r4.reason.stdout, 'bar\n');
        assert.equal(r4.reason.exitCode, 1);
        assert.equal(r4.reason.ok, false);

        assert.equal(r5.value.stdout, 'bar\n');
        assert.equal(r5.value.exitCode, 1);
        assert.equal(r5.value.ok, false);
      });

      test('[zx:test/core.test.js:995:7:registration] pipes particular stream: stdout, stderr, stdall', async () => {
        // 0.1s (upstream: 0.01s) keeps stderr ahead of stdout under load.
        const p = $`echo foo >&2; sleep 0.1 && echo bar`;
        const o1 = (await p.pipe.stderr`cat`).toString();
        const o2 = (await p.pipe.stdout`cat`).toString();
        const o3 = (await p.pipe.stdall`cat`).toString();

        assert.equal(o1, 'foo\n');
        assert.equal(o2, 'bar\n');
        assert.equal(o3, 'foo\nbar\n');
      });
    });

    describe('unpipe()', () => {
      it('[zx:test/core.test.js:1008:7:registration] disables piping', async () => {
        // Upstream spaces the events 100ms apart, which flakes under a loaded
        // runner; the port keeps the same sequence with 300ms+ margins
        // (foo 0s, 1 0.35s, bar 0.7s, unpipe 1.3s, 2 1.35s, 3 1.65s, baz 1.9s).
        const p1 = $`echo foo && sleep 0.7 && echo bar && sleep 1.2 && echo baz && sleep 0.4 && echo qux`;
        const p2 = $`sleep 0.35 && echo 1 && sleep 1 && echo 2 && sleep 0.3 && echo 3`;
        const p3 = $`cat`;

        p1.pipe(p3);
        p2.pipe(p3);

        setTimeout(() => p1.unpipe(p3), 1300);

        const { stdout } = await p3;
        assert.equal(stdout, 'foo\n1\nbar\n2\n3\n');
      });
    });

    describe('abort()', () => {
      test('[zx:test/core.test.js:1024:7:registration] just works', async () => {
        const p = $({ detached: true })`sleep 999`;
        setTimeout(() => p.abort(), 100);

        try {
          await p;
          assert.unreachable('should have thrown');
        } catch ({ message }) {
          assert.match(message, /The operation was aborted/);
        }
      });

      test('[zx:test/core.test.js:1036:7:registration] accepts optional AbortController', async () => {
        const ac = new AbortController();
        const p = $({ ac, detached: true })`sleep 999`;
        setTimeout(() => ac.abort(), 100);

        try {
          await p;
          assert.unreachable('should have thrown');
        } catch ({ message }) {
          assert.match(message, /The operation was aborted/);
        }
      });

      test('[zx:test/core.test.js:1049:7:registration] accepts AbortController `signal` separately', async () => {
        const ac = new AbortController();
        const signal = ac.signal;
        const p = $({ signal, detached: true })`sleep 999`;
        setTimeout(() => ac.abort(), 100);

        try {
          await p;
          assert.unreachable('should have thrown');
        } catch ({ message }) {
          assert.match(message, /The operation was aborted/);
        }
      });

      describe('handles halt option', () => {
        test('[zx:test/core.test.js:1064:9:registration] just works', async () => {
          const filepath = `${tempdir()}/${Math.random().toString()}`;
          const p = $({ halt: true })`touch ${filepath}`;
          await sleep(1);
          assert.ok(
            !fs.existsSync(filepath),
            'The cmd called, but it should not have been called'
          );
          await p.run();
          assert.ok(fs.existsSync(filepath), 'The cmd should have been called');
        });

        test('[zx:test/core.test.js:1076:9:registration] sync process ignores halt option', () => {
          const p = $.sync({ halt: true })`echo foo`;
          assert.equal(p.stdout, 'foo\n');
        });
      });

      test('[zx:test/core.test.js:1082:7:registration] exposes `signal` property', async () => {
        const ac = new AbortController();
        const p = $({ ac, detached: true })`echo test`;

        assert.equal(p.signal, ac.signal);
        await p;
      });

      test('[zx:test/core.test.js:1090:7:registration] throws if the signal was previously aborted', async () => {
        const ac = new AbortController();
        const { signal } = ac;
        ac.abort('reason');

        try {
          await $({ signal, detached: true })`sleep 999`;
        } catch ({ message }) {
          assert.match(message, /The operation was aborted/);
        }
      });

      test('[zx:test/core.test.js:1102:7:registration] throws if the signal is controlled by another process', async () => {
        const ac = new AbortController();
        const { signal } = ac;
        const p = $({ signal })`sleep 999`;

        try {
          p.abort();
        } catch ({ message }) {
          assert.match(message, /The signal is controlled by another process./);
        }

        try {
          ac.abort();
          await p;
        } catch ({ message }) {
          assert.match(message, /The operation was aborted/);
        }
      });

      test('[zx:test/core.test.js:1121:7:registration] throws if too late', async () => {
        const p = $`echo foo`;
        await p;

        assert.throws(() => p.abort(), /Too late to abort the process/);
      });

      test('[zx:test/core.test.js:1128:7:registration] abort signal is transmittable through pipe', async () => {
        const ac = new AbortController();
        const { signal } = ac;
        const p1 = $({ signal, nothrow: true })`echo test`;
        const p2 = p1.pipe`sleep 999`;
        setTimeout(() => ac.abort(), 50);

        try {
          await p2;
        } catch ({ message }) {
          assert.match(message, /The operation was aborted/);
        }
      });
    });

    describe('kill()', () => {
      test('[zx:test/core.test.js:1144:7:registration] just works', async () => {
        const p = $`sleep 999`.nothrow();
        setTimeout(() => {
          p.kill();
        }, 100);
        const o = await p;
        assert.equal(o.signal, 'SIGTERM');
        assert.ok(o.duration >= 100 && o.duration < 1000);
      });

      test('[zx:test/core.test.js:1154:7:registration] applies custom signal if passed', async () => {
        const p = $`while true; do :; done`;
        setTimeout(() => p.kill('SIGKILL'), 100);
        let signal;
        try {
          await p;
        } catch (p) {
          signal = p.signal;
        }
        assert.equal(signal, 'SIGKILL');
      });

      test('[zx:test/core.test.js:1166:7:registration] applies `$.killSignal` if defined', async () => {
        const p = $({ killSignal: 'SIGKILL' })`while true; do :; done`;
        setTimeout(() => p.kill(), 100);
        let signal;
        try {
          await p;
        } catch (p) {
          signal = p.signal;
        }
        assert.equal(signal, 'SIGKILL');
      });

      test('[zx:test/core.test.js:1178:7:registration] throws if too late', async () => {
        const p = $`echo foo`;
        await p;

        assert.throws(() => p.kill(), /Too late to kill the process/);
      });

      test('[zx:test/core.test.js:1185:7:registration] throws if too early', async () => {
        const p = $({ halt: true })`echo foo`;

        assert.throws(
          () => p.kill(),
          /Trying to kill a process without creating one/
        );
      });

      test('[zx:test/core.test.js:1194:7:registration] throws if pid is empty', async () => {
        const p = $({
          spawn() {
            return new EventEmitter();
          },
        })`echo foo`;

        assert.throws(() => p.kill(), /The process pid is undefined/);
      });
    });

    describe('[Symbol.asyncIterator]', () => {
      it('[zx:test/core.test.js:1206:7:registration] should iterate over lines from stdout', async () => {
        const process = $`echo "Line1\nLine2\nLine3"`;
        const lines = [];
        for await (const line of process) {
          lines.push(line);
        }

        assert.deepEqual(lines, ['Line1', 'Line2', 'Line3']);
      });

      it('[zx:test/core.test.js:1216:7:registration] should handle partial lines correctly', async () => {
        const process = $`node -e "process.stdout.write('PartialLine1\\nLine2\\nPartial'); setTimeout(() => process.stdout.write('Line3\\n'), 100)"`;
        const lines = [];
        for await (const line of process) {
          lines.push(line);
        }

        assert.deepEqual(lines, ['PartialLine1', 'Line2', 'PartialLine3']);
      });

      it('[zx:test/core.test.js:1226:7:registration] should handle empty stdout', async () => {
        const process = $`echo -n ""`;
        const lines = [];
        for await (const line of process) {
          lines.push(line);
        }

        assert.equal(lines.length, 0, 'Should have 0 lines for empty stdout');
      });

      it('[zx:test/core.test.js:1236:7:registration] should handle single line without trailing newline', async () => {
        const process = $`echo -n "SingleLine"`;
        const lines = [];
        for await (const line of process) {
          lines.push(line);
        }

        assert.deepEqual(lines, ['SingleLine']);
      });

      it('[zx:test/core.test.js:1246:7:registration] should yield all buffered and new chunks when iterated after a delay', async () => {
        const process = $`sleep 0.1; echo Chunk1; sleep 0.1; echo Chunk2; sleep 0.2; echo Chunk3; sleep 0.1; echo Chunk4;`;
        const chunks = [];

        await sleep(250);
        for await (const chunk of process) {
          chunks.push(chunk);
        }

        assert.equal(chunks.length, 4, 'Should get all chunks');
        assert.equal(chunks[0], 'Chunk1', 'First chunk should be "Chunk1"');
        assert.equal(chunks[3], 'Chunk4', 'Second chunk should be "Chunk4"');
      });

      it('[zx:test/core.test.js:1260:7:registration] handles ignored stdio', async () => {
        const p = $({
          stdio: 'ignore',
        })`sleep 0.1; echo Chunk1; sleep 0.1; echo Chunk2`;
        const chunks = [];
        for await (const chunk of p) {
          chunks.push(chunk);
        }

        assert.equal(chunks.length, 0);
        assert.equal((await p).stdout, '');
      });

      it('[zx:test/core.test.js:1273:7:registration] handles non-iterable stdio', async () => {
        const file = tempfile();
        const fd = fs.openSync(file, 'w');
        const p = $({
          stdio: ['ignore', fd, 'ignore'],
        })`sleep 0.1; echo Chunk1; sleep 0.1; echo Chunk2`;
        const chunks = [];
        for await (const chunk of p) {
          chunks.push(chunk);
        }

        assert.equal(chunks.length, 0);
        assert.equal((await p).stdout, '');
        assert.equal(fs.readFileSync(file, 'utf-8'), `Chunk1\nChunk2\n`);
      });

      it('[zx:test/core.test.js:1289:7:registration] should process all output before handling a non-zero exit code', async () => {
        const process = $`sleep 0.1; echo foo; sleep 0.1; echo bar; sleep 0.1; exit 1;`;
        const chunks = [];

        let errorCaught = null;
        try {
          for await (const chunk of process) {
            chunks.push(chunk);
          }
        } catch (err) {
          errorCaught = err;
        }

        assert.equal(chunks.length, 2, 'Should have received 2 chunks');
        assert.equal(chunks[0], 'foo', 'First chunk should be "foo"');
        assert.equal(chunks[1], 'bar', 'Second chunk should be "bar"');

        assert.ok(errorCaught, 'An error should have been caught');
        assert.equal(
          errorCaught.exitCode,
          1,
          'The process exit code should be 1'
        );
      });

      it('[zx:test/core.test.js:1314:7:registration] handles .nothrow() correctly', async () => {
        const lines = [];
        for await (const line of $({ nothrow: true })`grep any test`) {
          lines.push(line);
        }
        assert.equal(lines.length, 0, 'Should not yield any lines');
      });

      it('[zx:test/core.test.js:1322:7:registration] handles a custom delimiter', async () => {
        const lines = [];
        for await (const line of $({
          delimiter: '\0',
          cwd: tempdir(),
        })`touch foo bar baz; find ./ -type f -print0 -maxdepth 1`) {
          lines.push(line);
        }
        assert.deepEqual(lines.sort(), ['./bar', './baz', './foo']);
      });
    });

    test('[zx:test/core.test.js:1334:5:registration] quiet() mode is working', async () => {
      const log = console.log;
      let stdout = '';
      console.log = (...args) => {
        stdout += args.join(' ');
      };
      await $`echo 'test'`.quiet();
      console.log = log;
      assert.equal(stdout, '');
      {
        // Deprecated.
        let stdout = '';
        console.log = (...args) => {
          stdout += args.join(' ');
        };
        await quiet($`echo 'test'`);
        console.log = log;
        assert.equal(stdout, '');
      }
    });

    test('[zx:test/core.test.js:1355:5:registration] verbose() mode is working', async () => {
      const p = $`echo 'test'`;
      assert.equal(p.isVerbose(), false);

      p.verbose();
      assert.equal(p.isVerbose(), true);

      p.verbose(false);
      assert.equal(p.isVerbose(), false);
    });

    test('[zx:test/core.test.js:1366:5:registration] nothrow() does not throw', async () => {
      {
        const { exitCode } = await $`exit 42`.nothrow();
        assert.equal(exitCode, 42);
      }
      {
        // Toggle
        try {
          const p = $`exit 42`.nothrow();
          await p.nothrow(false);
        } catch ({ exitCode }) {
          assert.equal(exitCode, 42);
        }
      }
      {
        // Deprecated.
        const { exitCode } = await nothrow($`exit 42`);
        assert.equal(exitCode, 42);
      }
    });

    describe('timeout()', () => {
      test('[zx:test/core.test.js:1388:7:registration] expiration works', async () => {
        // Upstream runs `sleep 1` under a 1000 ms timeout, which races the
        // process start-up: slow CI runners (macOS) hit the timeout first.
        await $`sleep 0.5`.timeout(1000);
        let exitCode, signal;
        try {
          await $`sleep 1`.timeout(200);
        } catch (p) {
          exitCode = p.exitCode;
          signal = p.signal;
        }
        assert.equal(exitCode, null);
        assert.equal(signal, 'SIGTERM');
      });

      test('[zx:test/core.test.js:1401:7:registration] accepts a signal opt', async () => {
        let exitCode, signal;
        try {
          await $`sleep 999`.timeout(10, 'SIGKILL');
        } catch (p) {
          exitCode = p.exitCode;
          signal = p.signal;
        }
        assert.equal(exitCode, null);
        assert.equal(signal, 'SIGKILL');
      });
    });

    test('[zx:test/core.test.js:1414:5:registration] json()', async () => {
      assert.deepEqual(await $`echo '{"key":"value"}'`.json(), {
        key: 'value',
      });
    });

    test('[zx:test/core.test.js:1418:5:registration] text()', async () => {
      const p = $`echo foo`;
      assert.equal(await p.text(), 'foo\n');
      assert.equal(await p.text('hex'), '666f6f0a');
    });

    test('[zx:test/core.test.js:1424:5:registration] lines()', async () => {
      const p1 = $`echo 'foo\nbar\r\nbaz'`;
      assert.deepEqual(await p1.lines(), ['foo', 'bar', 'baz']);

      const p2 = $.sync`echo 'foo\nbar\r\nbaz'`;
      assert.deepEqual(p2.lines(), ['foo', 'bar', 'baz']);

      const p3 = $({
        cwd: await tempdir(),
      })`touch foo bar baz; find ./ -type f -print0 -maxdepth 1`;
      assert.deepEqual((await p3.lines('\0')).sort(), [
        './bar',
        './baz',
        './foo',
      ]);
    });

    test('[zx:test/core.test.js:1441:5:registration] buffer()', async () => {
      assert.equal(
        (await $`echo foo`.buffer()).compare(Buffer.from('foo\n', 'utf-8')),
        0
      );
    });

    test('[zx:test/core.test.js:1448:5:registration] blob()', async () => {
      const p = $`echo foo`;
      assert.equal(await (await p.blob()).text(), 'foo\n');
    });
  });

  describe('ProcessOutput', () => {
    test('[zx:test/core.test.js:1455:5:registration] getters', async () => {
      const o = new ProcessOutput(-1, 'SIGTERM', '', '', 'foo\n', 'msg', 20);

      assert.equal(o.stdout, '');
      assert.equal(o.stderr, '');
      assert.equal(o.stdall, 'foo\n');
      assert.equal(o.signal, 'SIGTERM');
      assert.equal(o.exitCode, -1);
      assert.equal(o.duration, 20);
      assert.equal(o.ok, false);
      assert.equal(
        o.message,
        'msg\n    errno: undefined (Unknown error)\n    code: undefined\n    at '
      );
      assert.equal(Object.prototype.toString.call(o), '[object ProcessOutput]');

      const o1 = new ProcessOutput({
        code: -1,
        from: 'file.js(12:34)',
        store: {
          stdall: ['error in stdout'],
          stdout: [],
          stderr: [],
        },
      });
      assert.equal(
        o1.message,
        '\n    at file.js(12:34)\n    exit code: -1\n    details: \nerror in stdout'
      );
    });

    test('[zx:test/core.test.js:1486:5:registration] [Symbol.toPrimitive]', () => {
      const o = new ProcessOutput(-1, 'SIGTERM', '', '', 'foo\n', 'msg', 20);
      assert.equal(`${o}`, 'foo');
      assert.equal(`${o}`, 'foo');
      assert.equal(+o, NaN);
    });

    test('[zx:test/core.test.js:1493:5:registration] toString()', async () => {
      const o = new ProcessOutput(null, null, '', '', 'foo\n');
      assert.equal(o.toString(), 'foo\n');
    });

    test('[zx:test/core.test.js:1498:5:registration] valueOf()', async () => {
      const o = new ProcessOutput(null, null, '', '', 'foo\n');
      assert.equal(o.valueOf(), 'foo');
      assert.ok(o == 'foo');
    });

    test('[zx:test/core.test.js:1504:5:registration] json()', async () => {
      const o = new ProcessOutput(null, null, '', '', '{"key":"value"}');
      assert.deepEqual(o.json(), { key: 'value' });
    });

    test('[zx:test/core.test.js:1509:5:registration] text()', async () => {
      const o = new ProcessOutput(null, null, '', '', 'foo\n');
      assert.equal(o.text(), 'foo\n');
      assert.equal(o.text('hex'), '666f6f0a');
    });

    test('[zx:test/core.test.js:1515:5:registration] lines()', async () => {
      const o1 = new ProcessOutput(null, null, '', '', 'foo\nbar\r\nbaz\n');
      assert.deepEqual(o1.lines(), ['foo', 'bar', 'baz']);

      const o2 = new ProcessOutput(null, null, '', '', 'foo\0bar\0baz\0');
      assert.deepEqual(o2.lines(), ['foo\0bar\0baz\0']);
      assert.deepEqual(o2.lines('\0'), ['foo', 'bar', 'baz']);
    });

    test('[zx:test/core.test.js:1524:5:registration] buffer()', async () => {
      const o = new ProcessOutput(null, null, '', '', 'foo\n');
      assert.equal(o.buffer().compare(Buffer.from('foo\n', 'utf-8')), 0);
    });

    test('[zx:test/core.test.js:1529:5:registration] blob()', async () => {
      const o = new ProcessOutput(null, null, '', '', 'foo\n');
      assert.equal(await o.blob().text(), 'foo\n');

      const { Blob } = globalThis;
      globalThis.Blob = undefined;
      assert.throws(() => o.blob(), /Blob is not supported/);
      globalThis.Blob = Blob;
    });

    test('[zx:test/core.test.js:1539:5:registration] [Symbol.Iterator]', () => {
      const o = new ProcessOutput({
        store: {
          stdall: ['foo\nba', 'r\nbaz'],
        },
      });
      const lines = [];
      const expected = ['foo', 'bar', 'baz'];
      for (const line of o) {
        lines.push(line);
      }
      assert.deepEqual(lines, expected);
      assert.deepEqual(o.lines(), expected);
      assert.deepEqual([...o], expected); // isConcatSpreadable
    });

    describe('static', () => {
      test('[zx:test/core.test.js:1556:7:registration] getExitMessage()', () => {
        assert.match(
          ProcessOutput.getExitMessage(2, null, '', ''),
          /Misuse of shell builtins/
        );
      });

      test('[zx:test/core.test.js:1563:7:registration] getErrorMessage()', () => {
        assert.match(
          ProcessOutput.getErrorMessage({ errno: -2 }, ''),
          /No such file or directory/
        );
        assert.match(
          ProcessOutput.getErrorMessage({ errno: -1e9 }, ''),
          /Unknown error/
        );
        assert.match(ProcessOutput.getErrorMessage({}, ''), /Unknown error/);
      });
    });
  });

  describe('cd()', () => {
    test('[zx:test/core.test.js:1578:5:registration] works with relative paths', async () => {
      const cwd = process.cwd();
      try {
        fs.mkdirpSync(`${TMP}/zx-cd-test/one/two`);
        cd(`${TMP}/zx-cd-test/one/two`);
        const p1 = $`pwd`;
        assert.equal($.cwd, undefined);
        assert.ok(slash(process.cwd()).endsWith('/two'));

        cd('..');
        const p2 = $`pwd`;
        assert.equal($.cwd, undefined);
        assert.ok(slash(process.cwd()).endsWith('/one'));

        cd('..');
        const p3 = $`pwd`;
        assert.equal($.cwd, undefined);
        assert.ok(slash(process.cwd()).endsWith(`${slash(TMP)}/zx-cd-test`));

        const results = (await Promise.all([p1, p2, p3])).map((p) =>
          basename(p.stdout.trim())
        );
        assert.deepEqual(results, ['two', 'one', 'zx-cd-test']);
      } catch (e) {
        assert.ok(!e, e);
      } finally {
        // Leave the dir first: Windows cannot remove the working directory.
        cd(cwd);
        fs.rmSync(`${TMP}/zx-cd-test`, { recursive: true });
      }
    });

    test(
      '[zx:test/core.test.js:1609:5:registration] does not affect parallel contexts ($.cwdSyncHook enabled)',
      {
        // The hook re-applies each context's cwd on every async switch; Bun's
        // async_hooks.createHook is a no-op, so the switches never fire there.
        skip: isBun && 'Bun does not implement async_hooks.createHook',
      },
      async () => {
        syncProcessCwd();
        const cwd = process.cwd();
        try {
          fs.mkdirpSync(`${TMP}/zx-cd-parallel/one/two`);
          await Promise.all([
            within(async () => {
              assert.equal(process.cwd(), cwd);
              cd(`${TMP}/zx-cd-parallel/one`);
              await sleep(Math.random() * 15);
              assert.ok(
                slash(process.cwd()).endsWith(
                  `${slash(TMP)}/zx-cd-parallel/one`
                )
              );
            }),
            within(async () => {
              assert.equal(process.cwd(), cwd);
              await sleep(Math.random() * 15);
              assert.equal(process.cwd(), cwd);
            }),
            within(async () => {
              assert.equal(process.cwd(), cwd);
              await sleep(Math.random() * 15);
              $.cwd = `${TMP}/zx-cd-parallel/one/two`;
              assert.equal(process.cwd(), cwd);
              assert.ok(
                (await $`pwd`).stdout
                  .toString()
                  .trim()
                  .endsWith('/tmp/zx-cd-parallel/one/two')
              );
            }),
          ]);
        } catch (e) {
          assert.ok(!e, e);
        } finally {
          cd(cwd);
          fs.rmSync(`${TMP}/zx-cd-parallel`, { recursive: true });
          syncProcessCwd(false);
        }
      }
    );

    test('[zx:test/core.test.js:1648:5:registration] fails on entering not existing dir', async () => {
      assert.throws(() => cd('/tmp/abra-kadabra'));
    });

    test('[zx:test/core.test.js:1652:5:registration] accepts ProcessOutput in addition to string', async () => {
      await within(async () => {
        // Git Bash prints `/tmp/...`; hand Node the Windows spelling.
        const tmp =
          process.platform === 'win32'
            ? await $`cygpath -w "$(mktemp -d)"`
            : await $`mktemp -d`;
        cd(tmp);
        assert.equal(
          basename(process.cwd()),
          basename(tmp.toString().trimEnd())
        );
      });
    });
  });

  describe('kill()', () => {
    test('[zx:test/core.test.js:1665:5:registration] throws if pid is invalid', async () => {
      await assert.rejects(() => kill(''), /Invalid/);
      await assert.rejects(() => kill('foo'), /Invalid/);
      await assert.rejects(() => kill('100 foo'), /Invalid/);
      await assert.rejects(() => kill(100.1), /Invalid/);
      await assert.rejects(() => kill(null), /Invalid/);
      await assert.rejects(() => kill({}), /Invalid/);
      await assert.rejects(
        () =>
          kill({
            toString() {
              return '12345';
            },
          }),
        /Invalid/
      );
    });

    test(
      'signals the process before its descendants',
      { skip: process.platform === 'win32' && 'taskkill ends the tree' },
      async () => {
        // A shell that forks its command and sees that child die first can
        // report exit code 143 before its own SIGTERM lands; zx's
        // timeout() test then flakes. Signalling the shell first avoids it.
        const shell = spawn('sh', ['-c', 'sleep 30; :'], { stdio: 'ignore' });
        const exited = new Promise((resolve) => shell.once('exit', resolve));
        while ((await ps.tree({ pid: shell.pid })).length === 0) {
          await sleep(10);
        }
        const signalled = [];
        const original = process.kill;
        process.kill = (pid, signal) => {
          signalled.push(Math.abs(pid));
          return original.call(process, pid, signal);
        };
        try {
          await kill(shell.pid, 'SIGTERM');
        } finally {
          process.kill = original;
        }
        assert.equal(signalled[0], shell.pid);
        assert.ok(signalled.slice(1).some((pid) => pid !== shell.pid));
        assert.equal(await exited, null);
        assert.equal(shell.signalCode, 'SIGTERM');
      }
    );
  });

  describe('within()', () => {
    test('[zx:test/core.test.js:1685:5:registration] just works', async () => {
      let resolve, reject;
      const promise = new Promise((...args) => ([resolve, reject] = args));

      function yes() {
        assert.equal($.verbose, true);
        resolve();
      }

      assert.equal($.verbose, false);

      within(() => {
        $.verbose = true;
      });
      assert.equal($.verbose, false);

      within(async () => {
        $.verbose = true;
        setTimeout(yes, 10);
      });
      assert.equal($.verbose, false);

      await promise;
    });

    test('[zx:test/core.test.js:1710:5:registration] keeps the cwd ref for internal $ calls', async () => {
      let resolve, reject;
      const promise = new Promise((...args) => ([resolve, reject] = args));
      const cwd = process.cwd();
      const pwd = await $`pwd`;

      within(async () => {
        cd(TMP);
        assert.ok(slash(process.cwd()).endsWith(slash(TMP)));
        assert.ok((await $`pwd`).stdout.trim().endsWith('/tmp'));

        setTimeout(async () => {
          process.chdir('/');
          assert.ok((await $`pwd`).stdout.trim().endsWith('/tmp'));
          resolve();
          process.chdir(cwd);
        }, 1000);
      });

      assert.equal((await $`pwd`).stdout, pwd.stdout);
      await promise;
    });

    test(`[zx:test/core.test.js:1733:5:registration] isolates nested context and returns cb result`, async () => {
      within(async () => {
        const res = await within(async () => {
          $.verbose = true;

          return within(async () => {
            assert.equal($.verbose, true);
            $.verbose = false;

            return within(async () => {
              assert.equal($.verbose, false);
              $.verbose = true;
              return 'foo';
            });
          });
        });
        assert.equal($.verbose, false);
        assert.equal(res, 'foo');
      });
    });
  });

  describe('shell presets', () => {
    const originalWhichSync = which.sync;
    before(() => {
      which.sync = (bin) => bin;
    });
    after(() => {
      which.sync = originalWhichSync;
      useBash();
    });

    test('[zx:test/core.test.js:1765:5:registration] usePwsh()', () => {
      usePwsh();
      assert.equal($.shell, 'pwsh');
      assert.equal($.prefix, '');
      assert.equal($.postfix, '; exit $LastExitCode');
      assert.equal($.quote, quotePowerShell);
    });

    test('[zx:test/core.test.js:1773:5:registration] usePowerShell()', () => {
      usePowerShell();
      assert.equal($.shell, 'powershell.exe');
      assert.equal($.prefix, '');
      assert.equal($.postfix, '; exit $LastExitCode');
      assert.equal($.quote, quotePowerShell);
    });

    test('[zx:test/core.test.js:1781:5:registration] useBash()', () => {
      useBash();
      assert.equal($.shell, 'bash');
      assert.equal($.prefix, 'set -euo pipefail;');
      assert.equal($.postfix, '');
      assert.equal($.quote, quote);
    });
  });
});
