import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const workflow = (name) =>
  Bun.YAML.parse(
    readFileSync(
      resolve(import.meta.dir, `../../.github/workflows/${name}.yml`),
      'utf8'
    )
  );

test('issue #209: dependency review cannot turn an unavailable API into success', () => {
  const steps = workflow('security').jobs['dependency-review'].steps;
  const review = steps.find((step) =>
    step.uses?.startsWith('actions/dependency-review-action@')
  );
  expect(review.if).toBeUndefined();
  expect(steps.some((step) => step.run?.includes('enabled=false'))).toBe(false);
});

for (const language of ['js', 'rust']) {
  test(`issue #209: manual ${language} releases require successful checks on main`, () => {
    const jobs = workflow(language).jobs;
    expect(jobs.lint.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(jobs.test.needs).toContain('lint');
    expect(jobs.test.if).toContain("needs.lint.result == 'success'");
    const release = jobs['instant-release'];
    expect(release.needs).toContain('lint');
    expect(release.needs).toContain('test');
    expect(release.if).toContain("github.ref == 'refs/heads/main'");
    expect(release.if).toContain("needs.lint.result == 'success'");
    expect(release.if).toContain("needs.test.result == 'success'");
  });
}

test('issue #209: a parity exemption only exempts paired changes, not executable checks', () => {
  const job = workflow('parity').jobs.parity;
  expect(job.if ?? '').not.toContain('parity-exempt');
  const paired = job.steps.find(
    (step) => step.name === 'Check JavaScript/Rust implementation parity'
  );
  expect(paired.if).toContain('parity-exempt');
  const merge = job.steps.findIndex((step) =>
    step.run?.includes('simulate-fresh-merge.sh')
  );
  const execute = job.steps.findIndex((step) =>
    step.run?.includes('scripts/check-parity.mjs')
  );
  expect(merge).toBeGreaterThan(-1);
  expect(merge).toBeLessThan(execute);
});

test('issue #209: source changes trigger both language benchmark checks', () => {
  for (const event of ['push', 'pull_request']) {
    expect(workflow('benchmarks').on[event].paths).toContain('js/src/**');
    expect(workflow('benchmarks').on[event].paths).toContain('rust/src/**');
  }
});

test('issue #209: Pages configuration fails before dependency installation', () => {
  const job = workflow('docs').jobs.deploy;
  expect(job.if).toContain("github.ref == 'refs/heads/main'");
  const configure = job.steps.findIndex((step) =>
    step.uses?.startsWith('actions/configure-pages@')
  );
  const install = job.steps.findIndex((step) =>
    step.run?.includes('bun install')
  );
  expect(configure).toBeLessThan(install);
});

// Run the actual Linux workflow against a tiny local remote. The cumulative
// PR still changes code when the final commit removes its initial .gitkeep.
test.skipIf(process.platform !== 'linux')(
  'issue #272: compare the pushed range for placeholder updates',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'pr-changes-'));
    try {
      const git = (...args) =>
        execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
      git('init', '-q');
      git('config', 'uploadpack.allowFilter', 'true');
      const commit = () => {
        git('add', '-A');
        git(
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.org',
          'commit',
          '-qm',
          'fixture'
        );
        return git('rev-parse', 'HEAD');
      };
      writeFileSync(join(root, 'README.md'), 'base');
      const base = commit();
      writeFileSync(join(root, '.gitkeep'), 'task');
      const opened = commit();
      writeFileSync(join(root, 'source.js'), 'code');
      const code = commit();
      git('rm', '.gitkeep');
      const reverted = commit();
      git('mv', 'source.js', '.gitkeep');
      const renamed = commit();

      const step = workflow('pr-changes').jobs.compare.steps[0];
      const compare = (before, after) =>
        execFileSync(
          'bash',
          ['-e', '-c', `touch output\n${step.run}\ncat output`],
          {
            cwd: mkdtempSync(join(root, 'runner-')),
            env: {
              ...process.env,
              REPOSITORY: pathToFileURL(root).href,
              BEFORE: before,
              AFTER: after,
              GITHUB_OUTPUT: 'output',
            },
            encoding: 'utf8',
            stdio: 'pipe',
          }
        ).trim();
      expect(compare(base, opened)).toBe('placeholder=true');
      expect(compare(code, reverted)).toBe('placeholder=true');
      expect(compare(opened, reverted)).toBe('');
      expect(compare(reverted, renamed)).toBe('');
      expect(compare('0'.repeat(40), reverted)).toBe('');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);
