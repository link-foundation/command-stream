import { Capture, CaptureError } from './$.process-runner-capture.mjs';
import { commandIterator, isCommandIterable } from './$.command-output.mjs';
// ProcessRunner virtual command methods - virtual command execution
// Part of the modular ProcessRunner architecture

import { trace } from './$.trace.mjs';
import { trackRunnerExit } from './$.process-runner-exit-wait.mjs';
import { safeWrite, stdinDataFromOptions } from './$.stream-utils.mjs';
import {
  applyVirtualProcessContext,
  effectiveCwd,
  effectiveEnv,
} from './$.process-context.mjs';
import {
  attachExitCodeAlias,
  createCommandError,
  createResult,
  executionErrorExitCode,
} from './$.result.mjs';

/**
 * Get stdin data from options
 * @param {object} options - Runner options
 * @returns {string} Stdin data
 */
function getStdinData(options) {
  return stdinDataFromOptions(options);
}

/**
 * Get exit code for cancellation signal
 * @param {string} signal - Cancellation signal
 * @returns {number} Exit code
 */
function getCancellationExitCode(signal) {
  if (signal === 'SIGINT') {
    return 130;
  }
  if (signal === 'SIGTERM') {
    return 143;
  }
  return 1;
}

/**
 * Create abort promise for non-generator handlers
 * @param {AbortController} abortController - Abort controller
 * @returns {Promise} Promise that rejects on abort
 */
function createAbortPromise(abortController) {
  return new Promise((_, reject) => {
    if (abortController && abortController.signal.aborted) {
      reject(new Error('Command cancelled'));
    }
    if (abortController) {
      abortController.signal.addEventListener('abort', () => {
        reject(new Error('Command cancelled'));
      });
    }
  });
}

/**
 * Emit output and mirror if needed
 * @param {object} runner - ProcessRunner instance
 * @param {string} type - Output type (stdout/stderr)
 * @param {string} data - Output data
 */
function emitOutput(runner, type, data) {
  if (!data) {
    return;
  }
  const buf = Buffer.from(data);
  const stream = type === 'stdout' ? process.stdout : process.stderr;
  if (runner.options.mirror) {
    safeWrite(stream, buf);
  }
  runner._emitProcessedData(type, buf);
}

/**
 * Handle error in virtual command
 * @param {object} runner - ProcessRunner instance
 * @param {Error} error - Error that occurred
 * @param {object} shellSettings - Global shell settings
 * @returns {object} Result object
 */
function handleVirtualError(runner, error, shellSettings, shouldFinish) {
  // Handlers may throw system errors whose `code` is a POSIX errno string, so
  // normalize the status to a number before reporting it.
  let exitCode = executionErrorExitCode(error);
  if (runner._cancelled && runner._cancellationSignal) {
    exitCode = getCancellationExitCode(runner._cancellationSignal);
  }

  // Built through createResult so the nested `error.result` carries the
  // `exitCode` alias as well (issues #36 and #38).
  const result = createResult({
    code: exitCode,
    stdout: error.stdout ?? '',
    stderr: error.stderr ?? error.message,
    stdin: '',
  });

  emitOutput(runner, 'stderr', result.stderr);
  if (shouldFinish) {
    runner.finish(result);
  }

  if (shellSettings.errexit) {
    error.result = result;
    // `exitCode` is an alias for `code` for better compatibility (issue #38)
    attachExitCodeAlias(error, exitCode);
    throw error;
  }

  return result;
}

/**
 * Run async generator handler
 * @param {object} runner - ProcessRunner instance
 * @param {Function} handler - Generator handler
 * @param {Array} argValues - Argument values
 * @param {string} stdinData - Stdin data
 * @returns {Promise<object>} Result object
 */
async function runGeneratorHandler(runner, stdinData, output) {
  const collector = new Capture(runner.options);
  const generator = output;
  runner._virtualGenerator = generator;

  const cancelPromise = new Promise((resolve) => {
    runner._cancelResolve = resolve;
  });

  try {
    const iterator = commandIterator(generator);
    let done = false;

    while (!done && !runner._cancelled) {
      const result = await Promise.race([
        iterator.next(),
        cancelPromise.then(() => ({ done: true, cancelled: true })),
      ]);

      if (result.cancelled || runner._cancelled) {
        if (iterator.return) {
          await iterator.return();
        }
        break;
      }

      done = result.done;

      if (!done && !runner._cancelled && !runner._streamBreaking) {
        const buf = Buffer.from(result.value);
        if (runner.options.capture) {
          collector.append('stdout', buf);
        }

        emitOutput(runner, 'stdout', buf);
        await runner._waitForStreamCapacity();
      }
    }
  } finally {
    runner._virtualGenerator = null;
    runner._cancelResolve = null;
  }

  collector.append('stdin', stdinData);
  return collector.result(runner, { code: 0 });
}

/**
 * Run regular (non-generator) handler
 * @param {object} runner - ProcessRunner instance
 * @param {Function} handler - Handler function
 * @param {Array} argValues - Argument values
 * @param {string} stdinData - Stdin data
 * @returns {Promise<object>} Result object
 */
async function runRegularHandler(runner, handler, argValues, stdinData) {
  const commandOptions = {
    cwd: effectiveCwd(runner),
    env: effectiveEnv(runner) ?? process.env,
    options: runner.options,
    isCancelled: () => runner._cancelled,
  };

  const handlerPromise = handler({
    args: argValues,
    stdin: stdinData,
    abortSignal: runner._abortController?.signal,
    ...commandOptions,
  });

  const abortPromise = createAbortPromise(runner._abortController);
  let result;

  try {
    result = await Promise.race([handlerPromise, abortPromise]);
  } catch (err) {
    if (err.message === 'Command cancelled') {
      const exitCode = getCancellationExitCode(runner._cancellationSignal);
      result = { code: exitCode, stdout: '', stderr: '' };
    } else {
      throw err;
    }
  }

  if (isCommandIterable(result)) {
    return runGeneratorHandler(runner, stdinData, result);
  }

  emitOutput(runner, 'stdout', result.stdout);
  emitOutput(runner, 'stderr', result.stderr);
  await runner._waitForStreamCapacity();

  result = {
    ...result,
    code: result.code ?? 0,
    stdout: runner.options.capture ? (result.stdout ?? '') : undefined,
    stderr: runner.options.capture ? (result.stderr ?? '') : undefined,
    stdin: runner.options.capture ? stdinData : undefined,
  };

  if (runner.options.captureLimit !== undefined) {
    const collector = new Capture(runner.options);
    for (const stream of ['stdout', 'stderr', 'stdin']) {
      collector.append(stream, result[stream]);
    }
    return collector.result(runner, result);
  }
  return result;
}

/**
 * Attach virtual command methods to ProcessRunner prototype
 * @param {Function} ProcessRunner - The ProcessRunner class
 * @param {Object} deps - Dependencies
 */
export function attachVirtualCommandMethods(ProcessRunner, deps) {
  const { virtualCommands, globalShellSettings } = deps;

  ProcessRunner.prototype._runVirtual = async function (
    cmd,
    args,
    originalCommand = null,
    shouldFinish = false
  ) {
    trace('ProcessRunner', () => `_runVirtual | cmd=${cmd}`);

    const handler = virtualCommands.get(cmd);
    if (!handler) {
      throw new Error(`Virtual command not found: ${cmd}`);
    }

    try {
      // Special handling for streaming mode (stdin: "pipe")
      if (this.options.stdin === 'pipe') {
        const modifiedOptions = {
          ...this.options,
          cwd: effectiveCwd(this),
          env: effectiveEnv(this),
          stdin: 'pipe',
          _bypassVirtual: true,
        };
        const ProcessRunnerRef = this.constructor;
        const realRunner = new ProcessRunnerRef(
          { mode: 'shell', command: originalCommand || cmd },
          modifiedOptions
        );
        trackRunnerExit(this, realRunner);
        return await realRunner._doStartAsync();
      }

      const stdinData = getStdinData(this.options);
      const argValues = args.map((arg) =>
        arg.value !== undefined ? arg.value : arg
      );

      if (globalShellSettings.xtrace) {
        console.log(`+ ${originalCommand || `${cmd} ${argValues.join(' ')}`}`);
      }
      if (globalShellSettings.verbose) {
        console.log(`${originalCommand || `${cmd} ${argValues.join(' ')}`}`);
      }

      const result = await runRegularHandler(
        this,
        handler,
        argValues,
        stdinData
      );

      applyVirtualProcessContext(this, result);

      if (shouldFinish) {
        this.finish(result);
      }

      if (globalShellSettings.errexit && result.code !== 0) {
        throw createCommandError(
          `Command failed with exit code ${result.code}`,
          {
            code: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
            result,
          }
        );
      }

      return result;
    } catch (error) {
      if (error instanceof CaptureError) {
        throw error;
      }
      return handleVirtualError(this, error, globalShellSettings, shouldFinish);
    }
  };
}
