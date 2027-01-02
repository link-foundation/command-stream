// ProcessRunner stream and kill methods - streaming and process termination
// Part of the modular ProcessRunner architecture

import { ownedLeader } from './$.process-runner-workers.mjs';
import { inheritsProcessGroup } from './$.process-context.mjs';
import { spawnSync } from 'node:child_process';
import { trace, withCommandTrace } from './$.trace.mjs';
import { interruptedCapture } from './$.process-runner-capture.mjs';
import { getSignalExitCode } from './$.result.mjs';
import { StreamPipeline } from './stream-processing.mjs';
import {
  recordInterruptedExit,
  releaseChildListeners,
} from './$.process-runner-exit-wait.mjs';

const isBun = typeof globalThis.Bun !== 'undefined';

/**
 * Default milliseconds a child is given to handle the kill signal before
 * SIGKILL follows. Mirrors the Rust `kill_grace_ms` default.
 */
const DEFAULT_KILL_GRACE = 100;

/**
 * Send a signal to a process and its group
 * @param {number} pid - Process ID
 * @param {string} sig - Signal name (e.g., 'SIGTERM', 'SIGKILL')
 * @param {string} runtime - Runtime identifier for logging
 * @param {boolean} signalGroup - Whether the child leads a group we own
 * @returns {string[]} List of successful operations
 */
function sendSignalToProcess(pid, sig, runtime, signalGroup) {
  const operations = [];
  const prefix = runtime === 'Bun' ? 'Bun ' : '';

  if (process.platform === 'win32') {
    // Windows does not support negative PIDs for process groups. Stop the
    // complete tree before the direct child exits and its descendants lose
    // their parent relationship.
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (result.status === 0) {
      operations.push('taskkill tree');
      return operations;
    }
    trace(
      'ProcessRunner',
      () =>
        `taskkill failed for process ${pid}: ${result.error?.message || `exit ${result.status}`}`
    );
  }

  const deliveredSignal = process.platform === 'win32' ? 'SIGKILL' : sig;
  try {
    process.kill(pid, deliveredSignal);
    trace(
      'ProcessRunner',
      () => `Sent ${deliveredSignal} to ${prefix}process ${pid}`
    );
    operations.push(`${deliveredSignal} to process`);
  } catch (err) {
    trace(
      'ProcessRunner',
      () =>
        `Error sending ${deliveredSignal} to ${prefix}process: ${err.message}`
    );
  }

  if (process.platform === 'win32' || !signalGroup) {
    return operations;
  }

  try {
    process.kill(-pid, sig);
    trace(
      'ProcessRunner',
      () => `Sent ${sig} to ${prefix}process group -${pid}`
    );
    operations.push(`${sig} to group`);
  } catch (err) {
    trace(
      'ProcessRunner',
      () => `${prefix}process group ${sig} failed: ${err.message}`
    );
  }

  return operations;
}

/**
 * Check whether a process still exists, without signalling it.
 * @param {number} pid - Process ID
 * @returns {boolean} True when the process is still alive
 */
function processIsAlive(pid) {
  try {
    // Signal 0 performs the permission and existence checks without delivery.
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Schedule the forceful SIGKILL escalation that guarantees termination.
 *
 * The escalation is deliberately deferred: sending SIGKILL in the same tick as
 * the requested signal means a child that handles SIGTERM (to flush output,
 * remove a lock file, stop its own children) is destroyed before its handler
 * can run, so a "graceful" stop was never actually graceful.
 *
 * @param {number} pid - Process ID
 * @param {number} graceMilliseconds - Time to wait before SIGKILL
 * @param {string} runtime - Runtime identifier for logging
 * @param {boolean} signalGroup - Whether the child leads a group we own
 * @param {object} child - Child process whose exit status rules out PID reuse
 */
function scheduleForcefulEscalation(
  pid,
  graceMilliseconds,
  runtime,
  signalGroup,
  child
) {
  const timer = setTimeout(() => {
    if (
      child[ownedLeader] &&
      (Number.isInteger(child.exitCode) || child.signalCode)
    ) {
      return;
    }
    const alive = signalGroup
      ? processIsAlive(pid) || processIsAlive(-pid)
      : !Number.isInteger(child.exitCode) &&
        !child.signalCode &&
        processIsAlive(pid);
    if (!alive) {
      trace(
        'ProcessRunner',
        () => `Process ${pid} exited within the grace period; no SIGKILL needed`
      );
      return;
    }
    trace(
      'ProcessRunner',
      () => `Grace period elapsed, escalating to SIGKILL for process ${pid}`
    );
    sendSignalToProcess(pid, 'SIGKILL', runtime, signalGroup);
  }, graceMilliseconds);

  // The escalation must never be the reason the process stays alive: an
  // unref'd timer lets the runtime exit as soon as everything else is done.
  timer.unref?.();
}

/**
 * Kill a child process with escalating signals
 * @param {object} child - Child process object
 * @param {string} [signal] - Signal to send first (default 'SIGTERM')
 * @param {number} [graceMilliseconds] - Time the child is given to handle the
 *   signal before SIGKILL follows (default 100)
 * @returns {boolean} Whether a forceful signal was sent
 */
function signalChildProcess(
  child,
  signal = 'SIGTERM',
  graceMilliseconds = DEFAULT_KILL_GRACE,
  signalGroup = true
) {
  const runtime = isBun ? 'Bun' : 'Node';
  const pid = child.pid;
  if (
    (!signalGroup || child[ownedLeader]) &&
    (Number.isInteger(child.exitCode) || child.signalCode)
  ) {
    return false;
  }
  trace(
    'ProcessRunner',
    () =>
      `Killing ${runtime} process | ${JSON.stringify({ pid, signal, graceMilliseconds }, null, 2)}`
  );

  // SIGKILL cannot be handled, so there is nothing to wait for. A zero grace
  // period means the child is given no opportunity to handle the signal
  // either, so the requested signal is not delivered at all: anything done
  // between it and SIGKILL is a window the child can be scheduled in, which
  // would make "no grace" a race the child can win rather than a guarantee.
  // The reported exit code still comes from the signal that was requested.
  if (child[ownedLeader] && process.platform === 'win32') {
    // Closing the supervisor closes its private job. A tree walk could
    // additionally target work that left that job.
    child.kill('SIGKILL');
    return true;
  }
  const forceful = signal === 'SIGKILL' || !(graceMilliseconds > 0);
  const killOperations = sendSignalToProcess(
    pid,
    forceful ? 'SIGKILL' : signal,
    runtime,
    signalGroup
  );

  trace(
    'ProcessRunner',
    () => `${runtime} kill operations attempted: ${killOperations.join(', ')}`
  );

  // taskkill and the direct-child fallback are both forceful on Windows.
  // Retrying after a grace period could kill a different process that reused
  // the terminated child's PID.
  if (process.platform !== 'win32' && !forceful) {
    scheduleForcefulEscalation(
      pid,
      graceMilliseconds,
      runtime,
      signalGroup,
      child
    );
  }
  return forceful;
}

export function killChildProcess(
  child,
  signal,
  graceMilliseconds,
  signalGroup = true
) {
  if (!child?.pid) {
    return;
  }
  const forceful = signalChildProcess(
    child,
    signal,
    graceMilliseconds,
    signalGroup
  );
  if (forceful && isBun && process.platform !== 'win32') {
    try {
      child.kill();
      trace(
        'ProcessRunner',
        () => `Called child.kill() for Bun process ${child.pid}`
      );
    } catch (err) {
      trace(
        'ProcessRunner',
        () => `Error calling child.kill(): ${err.message}`
      );
    }
  }
  // waitForExit() still observes the real exit after the listeners go (#251).
  releaseChildListeners(child);
}

/**
 * Kill pipeline components (source and destination)
 * @param {object} spec - Process runner spec
 * @param {string} signal - Kill signal
 */
function killPipelineComponents(spec, signal) {
  if (spec?.mode !== 'pipeline') {
    return;
  }
  trace('ProcessRunner', () => 'Killing pipeline components');
  if (spec.source && typeof spec.source.kill === 'function') {
    spec.source.kill(signal);
  }
  if (spec.destination && typeof spec.destination.kill === 'function') {
    spec.destination.kill(signal);
  }
}

/**
 * Handle abort controller during kill
 * @param {AbortController} controller - The abort controller
 */
function abortController(controller) {
  if (!controller) {
    trace('ProcessRunner', () => 'No abort controller to abort');
    return;
  }
  trace(
    'ProcessRunner',
    () =>
      `Aborting internal controller | ${JSON.stringify({ wasAborted: controller?.signal?.aborted }, null, 2)}`
  );
  controller.abort();
  trace(
    'ProcessRunner',
    () =>
      `Internal controller aborted | ${JSON.stringify({ nowAborted: controller?.signal?.aborted }, null, 2)}`
  );
}

/**
 * Handle virtual generator cleanup during kill
 * @param {object} generator - The virtual generator
 * @param {string} signal - Kill signal
 */
function cleanupVirtualGenerator(generator, signal) {
  if (!generator) {
    trace(
      'ProcessRunner',
      () =>
        `No virtual generator to cleanup | ${JSON.stringify({ hasVirtualGenerator: false }, null, 2)}`
    );
    return;
  }

  trace(
    'ProcessRunner',
    () =>
      `Virtual generator found for cleanup | ${JSON.stringify(
        {
          hasReturn: typeof generator.return === 'function',
          hasThrow: typeof generator.throw === 'function',
          signal,
        },
        null,
        2
      )}`
  );

  if (generator.return) {
    trace('ProcessRunner', () => 'Closing virtual generator with return()');
    try {
      generator.return();
      trace('ProcessRunner', () => 'Virtual generator closed successfully');
    } catch (err) {
      trace(
        'ProcessRunner',
        () =>
          `Error closing generator | ${JSON.stringify({ error: err.message, stack: err.stack?.slice(0, 200) }, null, 2)}`
      );
    }
  } else {
    trace('ProcessRunner', () => 'Virtual generator has no return() method');
  }
}

/**
 * Kill the runner and create result
 * @param {object} runner - ProcessRunner instance
 * @param {string} signal - Kill signal
 */
function killRunner(runner, signal) {
  // The cancellation result below is synthetic; remember which process was
  // interrupted so waitForExit() can report its real exit (#251).
  recordInterruptedExit(runner);
  runner._cancelled = true;
  runner._cancellationSignal = signal;
  killPipelineComponents(runner.spec, signal);

  if (
    runner._activeNestedRunner &&
    !runner._activeNestedRunner.finished &&
    typeof runner._activeNestedRunner.kill === 'function'
  ) {
    trace('ProcessRunner', () => 'Killing active nested command', runner);
    runner._activeNestedRunner.kill(signal);
  }

  if (runner._cancelResolve) {
    trace('ProcessRunner', () => 'Resolving cancel promise', runner);
    runner._cancelResolve();
  }

  runner._stopInheritedStdin?.();
  abortController(runner._abortController);
  cleanupVirtualGenerator(runner._virtualGenerator, signal);

  if (runner._child && !runner.finished) {
    trace(
      'ProcessRunner',
      () => `Killing child process ${runner._child.pid}`,
      runner
    );
    try {
      killChildProcess(
        runner._child,
        signal,
        runner.options.killGrace,
        !inheritsProcessGroup(runner.options)
      );
      runner._child = null;
    } catch (err) {
      trace(
        'ProcessRunner',
        () => `Error killing process: ${err.message}`,
        runner
      );
      console.error('Error killing process:', err.message);
    }
  }

  const result = interruptedCapture(runner, {
    code: getSignalExitCode(signal),
    signal,
  });
  // Preserve the startup diagnostic when no command could run.
  if (
    runner._preAborted &&
    result.stderr === '' &&
    runner.options.captureLimit === undefined
  ) {
    result.stderr = `Process killed with ${signal}`;
  }
  runner.finish(result);
}

// Replay completed runners. Detached startup can settle without end/exit
// events, so also observe the promise when the iterator starts first.
function observeStreamCompletion(runner, onExit, onEnd, ended, onError) {
  const complete = (result) => {
    if (!ended()) {
      onExit(result.code, result.signal);
      onEnd();
    }
  };
  if (runner.finished && runner.result) {
    complete(runner.result);
  } else {
    runner.promise?.then(complete, (error) => {
      if (!ended()) {
        onError(error);
        onEnd();
      }
    });
  }
}

/**
 * Attach stream and kill methods to ProcessRunner prototype
 * @param {Function} ProcessRunner - The ProcessRunner class
 * @param {Object} deps - Dependencies (not used but kept for consistency)
 */
export function attachStreamKillMethods(ProcessRunner) {
  ProcessRunner.prototype[Symbol.asyncIterator] = async function* () {
    yield* this.stream();
  };

  ProcessRunner.prototype.stream = function (options = {}) {
    const runner = this;
    return new StreamPipeline(
      () => runner._iterateStream(options),
      true,
      () => {
        if (runner.started && !runner.finished) {
          runner.kill();
        }
      }
    );
  };

  ProcessRunner.prototype._iterateStream = async function* (options = {}) {
    const { highWaterMark, highWaterBytes } = streamLimits(options);
    trace(
      'ProcessRunner',
      () => `stream ENTER | started=${this.started}`,
      this
    );
    this._isStreaming = true;
    this._awaited = true;

    let buffer = [];
    let resolve;
    let startupError;
    let ended = false;
    let killed = false;
    const capacityWaiters = new Set();
    let bufferedBytes = 0;
    const pressure = () =>
      (buffer.length < highWaterMark && bufferedBytes < highWaterBytes) ||
      ended ||
      killed
        ? Promise.resolve()
        : new Promise((res) => {
            capacityWaiters.add(res);
          });
    this._streamConsumers ??= new Set();
    this._streamConsumers.add(pressure);

    const onData = (chunk) => {
      if (!killed) {
        buffer.push(chunk);
        bufferedBytes += chunkBytes(chunk);
        if (resolve) {
          resolve();
          resolve = null;
        }
      }
    };

    // Yield an explicit { type: 'exit', code, signal } chunk when the process exits so
    // consumers can observe the exit code from within the async iterator (see
    // issue #155). 'exit' is emitted by finish() right after 'end', so the
    // chunk is queued before the iterator drains and terminates.
    const onExit = (code, signal) => {
      if (!killed) {
        const exit = { type: 'exit', code, signal };
        if (this.result?.captureStatus) {
          exit.captureStatus = this.result.captureStatus;
        }
        buffer.push(exit);
        if (resolve) {
          resolve();
          resolve = null;
        }
      }
    };

    const onEnd = () => {
      ended = true;
      capacityWaiters.forEach((resolve) => resolve());
      capacityWaiters.clear();
      if (resolve) {
        resolve();
        resolve = null;
      }
    };

    this.on('data', onData);
    this.on('exit', onExit);
    this.on('end', onEnd);

    try {
      // Startup can finish synchronously when options.signal is already
      // aborted, so subscribe before starting to retain data/end/exit events.
      if (!this.started) {
        this._startAsync();
      }

      observeStreamCompletion(
        this,
        onExit,
        onEnd,
        () => ended,
        (error) => {
          startupError = error;
        }
      );
      while (!ended || buffer.length > 0) {
        if (buffer.length > 0) {
          const chunk = buffer.shift();
          if (chunk.type === 'exit' && this._captureError) {
            throw this._captureError;
          }
          bufferedBytes -= chunkBytes(chunk);
          capacityWaiters.forEach((resolve) => resolve());
          capacityWaiters.clear();
          this._streamYielding = true;
          yield chunk;
          this._streamYielding = false;
        } else if (!ended) {
          await new Promise((res) => {
            resolve = res;
          });
        }
      }
      if (startupError) {
        throw startupError;
      }
    } finally {
      this._streamConsumers.delete(pressure);
      capacityWaiters.forEach((resolve) => resolve());
      capacityWaiters.clear();
      this.off('data', onData);
      this.off('exit', onExit);
      this.off('end', onEnd);
      if (!this.finished) {
        killed = true;
        buffer = [];
        this._streamBreaking = true;
        this.kill();
      }
    }
  };

  ProcessRunner.prototype.kill = function (signal) {
    withCommandTrace(this.options, () => stopRunner(this, signal));
  };
}

function stopRunner(runner, signal) {
  // When no explicit signal is passed (e.g. the iterator auto-killing on
  // break), fall back to the configured `killSignal` option, then SIGTERM.
  const effectiveSignal = signal || runner.options?.killSignal || 'SIGTERM';
  trace(
    'ProcessRunner',
    () => `kill | signal=${effectiveSignal} finished=${runner.finished}`,
    runner
  );
  if (runner.finished) {
    return;
  }
  const child = runner._child;
  if (
    child?.pid &&
    (runner.options.interruption === 'caller' || runner._detachedChild)
  ) {
    if (!Number.isInteger(child.exitCode) && !child.signalCode) {
      signalChildProcess(
        child,
        effectiveSignal,
        runner.options.killGrace,
        !inheritsProcessGroup(runner.options)
      );
    }
    return;
  }
  killRunner(runner, effectiveSignal);
}

function chunkBytes(chunk) {
  return chunk.data?.byteLength ?? 0;
}
function streamLimits({ highWaterMark = 32, highWaterBytes = 1024 * 1024 }) {
  if (
    ![highWaterMark, highWaterBytes].every(
      (value) => Number.isSafeInteger(value) && value > 0
    )
  ) {
    throw new RangeError('Stream high water marks must be positive integers');
  }
  return { highWaterMark, highWaterBytes };
}
