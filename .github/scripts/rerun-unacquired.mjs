// Adapted from js-ai-driven-development-pipeline-template, scripts/rerun-unacquired.mjs.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function pages(endpoint, paginate = true) {
  const response = JSON.parse(
    execFileSync(
      'gh',
      ['api', ...(paginate ? ['--paginate', '--slurp'] : []), endpoint],
      {
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      }
    )
  );
  return paginate ? response : [response];
}

// Require GitHub's exact annotation. Empty steps alone can mean cancellation.
export function shouldRetry(run, get = pages) {
  if (run.conclusion !== 'failure' || run.run_attempt >= 3) {
    return false;
  }
  const base = 'repos/{owner}/{repo}';
  const path = `${base}/actions/runs/${run.id}`;
  const jobs = get(`${path}/attempts/${run.run_attempt}/jobs`).flatMap(
    (page) => page.jobs
  );
  const failed = jobs.filter(
    (job) => !['success', 'skipped', 'neutral'].includes(job.conclusion)
  );
  if (
    !failed.length ||
    !failed.every((job) => {
      if (
        !['failure', 'cancelled'].includes(job.conclusion) ||
        job.runner_name ||
        job.steps?.length
      ) {
        return false;
      }
      const id = job.check_run_url?.match(/\/check-runs\/(\d+)$/)?.[1];
      return (
        id &&
        get(`${base}/check-runs/${id}/annotations`)
          .flat()
          .some(({ message }) =>
            /^The job was not acquired by Runner of type hosted even after multiple attempts\.?$/i.test(
              message
            )
          )
      );
    })
  ) {
    return false;
  }
  const [current] = get(path, false);
  if (
    current.status !== 'completed' ||
    current.run_attempt !== run.run_attempt
  ) {
    return false;
  }
  const query = new URLSearchParams({
    branch: run.head_branch,
    event: run.event,
    per_page: '1',
  });
  const [latest] = get(
    `${base}/actions/workflows/${run.workflow_id}/runs?${query}`,
    false
  );
  return latest.workflow_runs[0]?.id === run.id;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { workflow_run: run } = JSON.parse(
    readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')
  );
  if (shouldRetry(run)) {
    console.log(
      `Retrying run ${run.id} after hosted runner acquisition failed`
    );
    execFileSync('gh', ['run', 'rerun', String(run.id), '--failed'], {
      stdio: 'inherit',
    });
  }
}
