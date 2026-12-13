/**
 * Compile-only tests for `command-stream/process-runner`.
 */

import { ProcessRunner as RootProcessRunner } from 'command-stream';
import {
  ProcessRunner,
  type ProcessExitStatus,
  type ProcessOptions,
  type StreamResult,
} from 'command-stream/process-runner';
import { expectType, type Equal } from './helpers.cjs';

export async function subpath(): Promise<void> {
  expectType<Equal<typeof ProcessRunner, typeof RootProcessRunner>>();
  const options: ProcessOptions = {
    mirror: false,
    interruption: 'caller',
    processGroup: 'inherit',
    windowsDetached: false,
  };
  const runner = new ProcessRunner({ mode: 'shell', command: 'true' }, options);
  expectType<Equal<ReturnType<typeof runner.detach>, boolean>>();
  const result = await runner;
  expectType<Equal<typeof result, StreamResult>>();
  expectType<Equal<typeof result.signal, NodeJS.Signals | null>>();
  const exit = await runner.waitForExit();
  expectType<Equal<typeof exit, ProcessExitStatus>>();
  expectType<Equal<typeof exit.code, number | null>>();
}
