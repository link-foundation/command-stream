import { test, expect, describe } from 'bun:test';
import { performance } from 'node:perf_hooks';
import './test-helper.mjs'; // Automatically sets up beforeEach/afterEach cleanup
import { $ } from '../src/$.mjs';
import { trace } from '../src/$.utils.mjs';

describe('Yes Command Cleanup Tests', () => {
  test('should stop yes command when breaking from async iteration', async () => {
    const cleanupListeners = () =>
      process
        .listeners('SIGINT')
        .filter((listener) =>
          listener.toString().includes('activeProcessRunners')
        );
    const originalListeners = cleanupListeners();
    const runner = $({ mirror: false })`yes "test output"`;
    let iterations = 0;
    const maxIterations = 5;

    for await (const chunk of runner.stream()) {
      iterations++;
      if (iterations >= maxIterations) {
        break; // This MUST stop the yes command
      }
    }

    // Verify the command finished
    expect(runner.finished).toBe(true);
    expect(iterations).toBe(maxIterations);

    expect(cleanupListeners()).toEqual(originalListeners);
  });

  test('should stop yes command when killed explicitly', async () => {
    const runner = $({ mirror: false, capture: false, errexit: false })`yes`;
    const started = performance.now();
    let chunks = 0;
    let cancelledAt;
    runner.on('data', () => {
      chunks++;
      if (chunks === 1) {
        cancelledAt = performance.now();
        runner.kill();
      }
    });

    const result = await runner.start();
    const finishedAt = performance.now();
    // The generator yields to setImmediate between chunks. Give a pending
    // iteration a chance to run before checking for output after cancellation.
    await new Promise((resolve) => setImmediate(resolve));
    trace('YesCleanup', () =>
      JSON.stringify({
        firstOutputMs: cancelledAt - started,
        cancellationMs: finishedAt - cancelledAt,
        chunks,
        signal: result.signal,
      })
    );

    expect(runner.finished).toBe(true);
    expect(result.signal).toBe('SIGTERM');
    expect(chunks).toBe(1);
  });

  test('should stop yes command on timeout', async () => {
    const runner = $({ mirror: false })`yes "timeout test"`;
    const startTime = Date.now();

    // Set a timeout
    const timeoutMs = 100;
    const timeoutPromise = new Promise((resolve, reject) => {
      setTimeout(() => {
        runner.kill();
        reject(new Error('timeout'));
      }, timeoutMs);
    });

    // Try to run forever, but timeout should stop it
    try {
      await Promise.race([runner, timeoutPromise]);
    } catch (e) {
      // Expected timeout
      expect(e.message).toContain('timeout');
    }

    const elapsed = Date.now() - startTime;
    // Allow more time for cleanup - CI environments can be slow
    expect(elapsed).toBeLessThan(timeoutMs + 2000);
    expect(runner.finished).toBe(true);
  });

  test('should stop yes when error occurs in handler', async () => {
    const runner = $({ mirror: false })`yes "error test"`;
    let iterations = 0;

    try {
      for await (const chunk of runner.stream()) {
        iterations++;
        if (iterations === 3) {
          throw new Error('Handler error');
        }
      }
    } catch (e) {
      expect(e.message).toBe('Handler error');
    }

    // The runner should be finished after error
    expect(runner.finished).toBe(true);
    expect(iterations).toBe(3);
  });

  test('should handle multiple yes commands without interference', async () => {
    const runners = [
      $({ mirror: false })`yes "first"`,
      $({ mirror: false })`yes "second"`,
      $({ mirror: false })`yes "third"`,
    ];

    const results = await Promise.all(
      runners.map(async (runner) => {
        let count = 0;
        for await (const chunk of runner.stream()) {
          count++;
          if (count >= 2) {
            break;
          }
        }
        return count;
      })
    );

    // All should have stopped at 2 iterations
    expect(results).toEqual([2, 2, 2]);

    // All should be finished
    runners.forEach((runner) => {
      expect(runner.finished).toBe(true);
    });
  });

  test('should cleanup yes command in subprocess', async () => {
    // Create a test script that runs yes and should exit cleanly
    const script = `
      import { $ } from './js/src/$.mjs';
      
      const runner = $({ mirror: false })\`yes "subprocess test"\`;
      let count = 0;
      
      for await (const chunk of runner.stream()) {
        count++;
        if (count >= 3) break;
      }
      
      console.log('COUNT:' + count);
      console.log('FINISHED:' + runner.finished);
      process.exit(0);
    `;

    // Run in subprocess
    const result = await $`node --input-type=module -e ${script}`;

    expect(result.stdout?.toString()).toContain('COUNT:3');
    expect(result.stdout?.toString()).toContain('FINISHED:true');
    expect(result.code).toBe(0);
  });
});
