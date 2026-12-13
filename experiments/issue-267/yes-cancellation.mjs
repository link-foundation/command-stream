// Run from the repository root with: bun experiments/issue-267/yes-cancellation.mjs
import { strict as assert } from 'node:assert';
import { performance } from 'node:perf_hooks';
import { $ } from '../../js/src/$.mjs';

// Model a finite event-loop stall without using CPU or collecting yes output.
const stall = () =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
const command = () => $({ mirror: false, capture: false, errexit: false })`yes`;

const oldRunner = command();
const beforeTimer = performance.now();
let timerFired;
setTimeout(() => {
  timerFired = performance.now();
  oldRunner.kill();
}, 10);
stall();
const oldResult = await oldRunner.start();
const oldElapsed = performance.now() - beforeTimer;
assert.equal(oldResult.signal, 'SIGTERM');
assert(oldElapsed >= 200);
console.log({
  oldElapsedMs: oldElapsed,
  timerFiredMs: timerFired - beforeTimer,
});

const newRunner = command();
let chunks = 0;
newRunner.on('data', () => {
  chunks++;
  if (chunks === 1) {
    newRunner.kill();
  }
});
stall();
const newResult = await newRunner.start();
await new Promise((resolve) => setImmediate(resolve));
assert.equal(chunks, 1);
assert.equal(newResult.signal, 'SIGTERM');
assert.equal(newRunner.finished, true);
console.log({ chunks, signal: newResult.signal, finished: newRunner.finished });
