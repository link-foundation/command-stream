import { test, expect } from 'bun:test';
import { shouldRetry } from '../../.github/scripts/rerun-unacquired.mjs';

const run = {
  id: 50861557296,
  conclusion: 'failure',
  run_attempt: 1,
  workflow_id: 1,
  head_branch: 'example',
  event: 'pull_request',
};
const job = {
  conclusion: 'cancelled',
  runner_name: '',
  steps: [],
  check_run_url:
    'https://api.github.com/repos/link-foundation/command-stream/check-runs/156991303518',
};
const message =
  'The job was not acquired by Runner of type hosted even after multiple attempts';

function api(jobs, annotation = message, latest = run.id) {
  return (path) => {
    if (path.endsWith('/jobs')) {
      return [{ jobs: [{ conclusion: 'success' }] }, { jobs }];
    }
    if (path.endsWith('/annotations')) {
      return [[], [{ message: annotation }]];
    }
    if (path.includes('/workflows/')) {
      return [{ workflow_runs: [{ id: latest }] }];
    }
    return [{ ...run, status: 'completed' }];
  };
}

test('retry only confirmed hosted runner shortages across all pages', () => {
  expect(shouldRetry(run, api([job]))).toBe(true);
  expect(shouldRetry(run, api([job], 'Cancelled'))).toBe(false);
  expect(
    shouldRetry(run, api([job, { ...job, conclusion: 'failure', steps: [{}] }]))
  ).toBe(false);
  expect(shouldRetry(run, api([{ ...job, runner_name: 'hosted' }]))).toBe(
    false
  );
  expect(shouldRetry(run, api([]))).toBe(false);
});

test('skip superseded runs and cap retries', () => {
  expect(shouldRetry(run, api([job], message, run.id + 1))).toBe(false);
  expect(shouldRetry({ ...run, run_attempt: 3 }, api([job]))).toBe(false);
});
