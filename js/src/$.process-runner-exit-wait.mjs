// ProcessRunner exit observation - waiting for the operating system processes
// a runner started to actually exit (issue #251).
//
// A managed `kill()` finishes the runner at once with the signal-derived
// cancellation result (e.g. code 143), before the child has handled the signal
// and exited, and it removes the child's listeners. Supervisors that must not
// release a resource (a browser profile, a port, a lock file) while the
// process can still use it need the real exit. `runner.waitForExit()` keeps
// the cancellation result unchanged and provides that exit separately.
//
// Every native process and nested runner a runner starts is registered here
// as an exit source. A child's observation is kept under a symbol and is
// re-attached whenever the runner strips the child's listeners, so it outlives
// kill() and cleanup.

import { readdirSync, readFileSync } from 'node:fs';
import { trace } from './$.trace.mjs';
import { normalizeBunExitSignal } from './$.process-runner-signal.mjs';

const isBun = typeof globalThis.Bun !== 'undefined';
const OBSERVATION = Symbol('command-stream.exitObservation');
const NO_PROCESS = Object.freeze({ code: null, signal: null });
const GROUP_POLL_MILLISECONDS = 25;

function finishedStatus(child) {
  if (Number.isInteger(child.exitCode) || child.signalCode) {
    return { code: child.exitCode ?? null, signal: child.signalCode ?? null };
  }
  return null;
}

/**
 * Observe a child's real exit. The promise resolves with `{ code, signal }`
 * once the process has exited, or with nulls when it never started.
 * @param {object} child - Node ChildProcess or Bun subprocess
 * @returns {Promise<{code: number|null, signal: string|null}>}
 */
export function observeChildExit(child) {
  if (!child || typeof child !== 'object') {
    return Promise.resolve(NO_PROCESS);
  }
  if (child[OBSERVATION]) {
    return child[OBSERVATION].promise;
  }
  let resolve;
  const observation = {
    settled: false,
    promise: new Promise((r) => {
      resolve = r;
    }),
    listen: null,
  };
  observation.settle = (status) => {
    if (!observation.settled) {
      observation.settled = true;
      trace(
        'ProcessRunner',
        () =>
          `Observed real exit | ${JSON.stringify({ pid: child.pid, ...status })}`
      );
      resolve(status);
    }
  };
  Object.defineProperty(child, OBSERVATION, { value: observation });

  if (!child.pid) {
    // A failed spawn has no pid; there is no process to wait for.
    observation.settle(NO_PROCESS);
  } else if (child.exited && typeof child.exited.then === 'function') {
    // Bun subprocess: its `exited` promise is unaffected by listener removal.
    child.exited.then(
      (code) => {
        const signal = normalizeBunExitSignal(code, child.signalCode);
        observation.settle({
          code: signal ? null : code,
          signal,
        });
      },
      () => observation.settle(NO_PROCESS)
    );
  } else if (typeof child.once === 'function') {
    observation.listen = () => {
      const status = finishedStatus(child);
      if (status) {
        observation.settle(status);
        return;
      }
      child.once('exit', (code, signal) =>
        observation.settle({
          code,
          signal: isBun ? normalizeBunExitSignal(code, signal) : signal,
        })
      );
    };
    observation.listen();
  } else {
    observation.settle(finishedStatus(child) ?? NO_PROCESS);
  }
  return observation.promise;
}

/**
 * Remove a child's listeners, as kill and cleanup do, while keeping its exit
 * observation attached.
 * @param {object} child - Node ChildProcess or Bun subprocess
 */
export function releaseChildListeners(child) {
  child.removeAllListeners?.();
  const observation = child[OBSERVATION];
  if (observation && !observation.settled) {
    observation.listen?.();
  }
}

/**
 * Does a Linux process group still have a member that has not exited? An
 * exited member stays a zombie until its parent reaps it; orphans are reaped
 * by init, but a container whose PID 1 does not reap them keeps the zombies
 * (and so the group) forever.
 * @param {number} pgid - Process group id
 * @returns {boolean|null} The answer, or null when /proc cannot be read
 */
function linuxGroupHasLiveMember(pgid) {
  let entries;
  try {
    entries = readdirSync('/proc');
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    let stat;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
    } catch {
      continue; // The process exited while the list was read.
    }
    // Fields after the parenthesized command: state, ppid, pgrp, ...
    const [state, , pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(pgrp) === pgid && state !== 'Z' && state !== 'X') {
      return true;
    }
  }
  return false;
}

function processGroupIsAlive(pgid) {
  try {
    // Signal 0 only checks that the group still has members.
    process.kill(-pgid, 0);
  } catch (err) {
    // EPERM still means the group exists; ESRCH means it is empty.
    return err?.code === 'EPERM';
  }
  if (process.platform === 'linux') {
    return linuxGroupHasLiveMember(pgid) ?? true;
  }
  return true;
}

/**
 * After a managed kill, a command's direct child is often a shell wrapper that
 * dies on the group signal at once while the grandchild doing the real work is
 * still handling it. When a POSIX child leads its own process group, the
 * command has exited only once that group is empty. A process group id cannot
 * be reused while the group has members, so polling it is safe; the remaining
 * race (the id being reused after the group emptied and before the next poll)
 * only delays the wait.
 * @param {Promise} promise - The direct child's exit status
 * @param {number} pid - The direct child's pid (its process group id)
 * @returns {Promise} The same status, once the process group is empty
 */
async function waitForProcessGroup(promise, pid) {
  const status = await promise;
  if (process.platform === 'win32' || !pid) {
    return status;
  }
  while (processGroupIsAlive(pid)) {
    await new Promise((resolve) =>
      setTimeout(resolve, GROUP_POLL_MILLISECONDS)
    );
  }
  return status;
}

function processExitSource(runner, promise, pid, running) {
  // Act on native exit, before waiting for EOF or a call to waitForExit().
  // Never target the parent group, a detached handoff or an individual PID.
  if (
    runner.options.cleanupWorkers &&
    pid > 0 &&
    process.platform !== 'win32'
  ) {
    const cleanup = promise.then(async (status) => {
      try {
        process.kill(-pid, 'SIGKILL');
        trace(
          'ProcessRunner',
          () => `Stopped owned worker group ${pid}`,
          runner
        );
      } catch (error) {
        // XNU's killpg1 returns EPERM when it finds a group containing
        // only zombies. After cancellation the first signal may already
        // have stopped every worker. Probe for disappearance without ever
        // sending another signal to a possibly reused group id.
        if (error.code === 'EPERM' && process.platform === 'darwin') {
          for (let attempt = 0; attempt < 10; attempt++) {
            await new Promise((resolve) =>
              setTimeout(resolve, GROUP_POLL_MILLISECONDS)
            );
            if (!processGroupIsAlive(pid)) {
              return status;
            }
          }
        }
        if (error.code !== 'ESRCH') {
          throw error;
        }
      }
      return waitForProcessGroup(Promise.resolve(status), pid);
    });
    // waitForExit() reports any OS error, even when called after cleanup.
    cleanup.catch((error) =>
      trace('ProcessRunner', () => error.message, runner)
    );
    return { wait: () => cleanup, running };
  }
  let groupExit;
  return {
    wait: (interrupted) =>
      interrupted ? (groupExit ??= waitForProcessGroup(promise, pid)) : promise,
    running,
  };
}

function addExitSource(runner, source) {
  (runner._exitSources ??= []).push(source);
  return source;
}

/**
 * Register a spawned child (or Bun subprocess) as an exit source.
 * @param {object} runner - ProcessRunner instance
 * @param {object} child - Child process
 */
export function trackChildExit(runner, child, signalGroup = true) {
  addExitSource(
    runner,
    processExitSource(
      runner,
      observeChildExit(child),
      signalGroup ? child?.pid : undefined,
      () => !child?.[OBSERVATION]?.settled
    )
  );
}

/**
 * Register an exit-status promise (a pipeline stage) as an exit source.
 * @param {object} runner - ProcessRunner instance
 * @param {Promise<{code: number|null, signal: string|null}>} status
 * @param {number} [pid] - The stage process id (its process group id)
 */
export function trackStatusExit(runner, status, pid) {
  let settled = false;
  const promise = Promise.resolve(status).then(
    (value) => {
      settled = true;
      return value;
    },
    () => {
      settled = true;
      return NO_PROCESS;
    }
  );
  addExitSource(
    runner,
    processExitSource(runner, promise, pid, () => !settled)
  );
}

/**
 * Register a nested runner (a sequence step or a `.pipe()` side) as an exit
 * source; waiting for it waits for every process it started.
 * @param {object} runner - ProcessRunner instance
 * @param {object} nested - Nested ProcessRunner
 */
export function trackRunnerExit(runner, nested) {
  addExitSource(runner, {
    wait: () => waitForExit(nested),
    running: () => !nested.finished,
  });
}

/**
 * Remember the latest native exit and the sources affected by a managed kill.
 * @param {object} runner - ProcessRunner instance
 */
export function recordInterruptedExit(runner) {
  if (runner._interruptedExit !== undefined) {
    return;
  }
  const sources = runner._exitSources ?? [];
  const latest = sources.at(-1);
  runner._interruptedExit = latest ?? null;
  // Completed stages may have left background daemons. Wait for the process
  // groups targeted by this kill, including the direct child's group if its
  // leader already exited but the runner is still draining the pipes.
  runner._interruptedExitSources = new Set(sources.filter((s) => s.running()));
  if (latest && runner._child?.pid) {
    runner._interruptedExitSources.add(latest);
  }
}

async function waitForRunnerSettled(runner) {
  if (!runner.promise && !runner.started) {
    // Like awaiting the runner, waiting for its exit starts it.
    runner._awaited = true;
    runner._startAsync();
  }
  // The runner's own rejection is reported to whoever awaits the runner;
  // waitForExit() only reports the process exit.
  runner.promise?.catch(() => {});
  if (runner.finished) {
    return;
  }
  // A killed nested runner is finished while its own start promise can stay
  // pending, and runners started through _doStartAsync() store no promise, so
  // whichever of the promise and the 'end' event comes first settles it.
  await new Promise((resolve) => {
    runner.once('end', resolve);
    runner.promise?.then(resolve, resolve);
  });
}

/**
 * Resolve with the real `{ code, signal }` after the runner has settled and
 * every process it started has exited.
 * @param {object} runner - ProcessRunner instance
 * @returns {Promise<{code: number|null, signal: string|null}>}
 */
export async function waitForExit(runner) {
  await waitForRunnerSettled(runner);
  const wait = (source) =>
    source.wait(runner._interruptedExitSources?.has(source));
  const sources = runner._exitSources ?? [];
  for (let seen = 0; seen < sources.length;) {
    const pending = sources.slice(seen);
    seen = sources.length;
    await Promise.all(pending.map(wait));
  }
  if (runner._interruptedExit) {
    return wait(runner._interruptedExit);
  }
  return {
    code: runner.result?.code ?? null,
    signal: runner.result?.signal ?? null,
  };
}

export function attachExitWaitMethods(ProcessRunner) {
  /**
   * Wait until every operating system process this runner started has
   * exited, and resolve with the real `{ code, signal }` of the command.
   * Starts the runner when it has not started yet.
   * @returns {Promise<{code: number|null, signal: string|null}>}
   */
  ProcessRunner.prototype.waitForExit = function () {
    return waitForExit(this);
  };
}
