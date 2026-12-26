// Guards the CI/CD invariants fixed for issue #199. actionlint and zizmor run in
// .github/workflows/workflows.yml and cover syntax and security, but neither one
// knows about the repository-specific rules below: how concurrency has to be
// shaped so a release is never cancelled mid-publish, that `always()` must not
// be used where `!cancelled()` is meant, and that matrix job names must stay
// distinguishable.
import { describe, test, expect } from 'bun:test';
import {
  readFileSync,
  readdirSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflowDir = join(repoRoot, '.github', 'workflows');

const workflowFiles = readdirSync(workflowDir)
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  .sort();

// A Windows checkout converts LF to CRLF; the assertions below match on `\n`.
const readText = (path) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

const workflows = workflowFiles.map((name) => {
  const text = readText(join(workflowDir, name));
  return { name, text, doc: Bun.YAML.parse(text) };
});

/**
 * Jobs that mutate repository state: push a commit or tag, publish a package,
 * open a release pull request, or deploy GitHub Pages. These are the ones that
 * must never be cancelled halfway.
 *
 * `contents: write` and `pages: write` identify persistent writes. A job can
 * hold `pull-requests: write` alone and still change no package, tag or site --
 * the security workflow only uses it to leave a review comment -- so putting
 * that job in the shared group would serialise every pull request needlessly.
 */
const isWriterJob = (job) => {
  const permissions = job.permissions ?? {};
  return permissions.contents === 'write' || permissions.pages === 'write';
};

// This call schedules no runner itself. The called job owns concurrency.
const isComparison = (job) => job.uses === './.github/workflows/pr-changes.yml';

const WRITER_GROUP = 'main-writer-${{ github.repository }}-main';

describe('workflow files', () => {
  test('at least the four known workflows are present', () => {
    expect(workflowFiles).toContain('js.yml');
    expect(workflowFiles).toContain('rust.yml');
    expect(workflowFiles).toContain('parity.yml');
    // Added for #199: nothing linted the workflows themselves before, and
    // nothing audited the dependency trees or analysed the sources.
    expect(workflowFiles).toContain('workflows.yml');
    expect(workflowFiles).toContain('security.yml');
  });

  test.each(workflows.map((w) => [w.name, w]))(
    '%s declares a least-privilege top-level permissions block',
    (_name, workflow) => {
      // Without an explicit block the job token keeps whatever the repository
      // default is, which is `write-all` on older repositories.
      expect(workflow.doc.permissions).toEqual({ contents: 'read' });
    }
  );

  test.each(workflows.map((w) => [w.name, w]))(
    '%s keeps secrets out of the workflow-level env block',
    (_name, workflow) => {
      // A workflow-level `env:` is inherited by every job, so declaring the
      // crates.io token there handed it to `cargo test` and `cargo clippy` on
      // pull requests -- both of which compile and run code from the branch
      // under review, via build.rs, proc macros or the tests themselves.
      // Publishing credentials belong on the jobs that publish.
      for (const [key, value] of Object.entries(workflow.doc.env ?? {})) {
        expect(`${key}: ${String(value).includes('secrets.')}`).toBe(
          `${key}: false`
        );
      }
    }
  );

  test.each(workflows.map((w) => [w.name, w]))(
    '%s uses !cancelled() rather than always()',
    (_name, workflow) => {
      // `always()` keeps a job running after the run is cancelled, so a
      // cancelled prerequisite still lets its dependents start.
      const conditions = Object.values(workflow.doc.jobs)
        .map((job) => String(job.if ?? ''))
        .filter((cond) => cond.includes('always()'));
      expect(conditions).toEqual([]);
    }
  );

  test.each(workflows.map((w) => [w.name, w]))(
    '%s has no expression interpolation inside run: blocks',
    (_name, workflow) => {
      // `${{ }}` is pasted into the shell before it runs; an attacker-controlled
      // value (a branch name on a fork PR) becomes shell code. Pass values
      // through `env:` instead.
      const offenders = [];
      for (const [jobId, job] of Object.entries(workflow.doc.jobs)) {
        for (const step of job.steps ?? []) {
          if (typeof step.run === 'string' && step.run.includes('${{')) {
            offenders.push(`${jobId}: ${step.name ?? step.run.slice(0, 40)}`);
          }
        }
      }
      expect(offenders).toEqual([]);
    }
  );

  test.each(workflows.map((w) => [w.name, w]))(
    '%s pins every third-party action to a full commit hash',
    (_name, workflow) => {
      // Matches .github/zizmor.yml: these publishers are trusted at tag
      // granularity, everything else must be hash-pinned.
      const refPinnedOwners = [
        'actions',
        'github',
        'docker',
        'astral-sh',
        'lycheeverse',
        'zizmorcore',
        'changesets',
      ];
      const offenders = [];
      for (const job of Object.values(workflow.doc.jobs)) {
        for (const step of job.steps ?? []) {
          const uses = step.uses;
          if (typeof uses !== 'string' || uses.startsWith('docker://')) {
            continue;
          }
          const [path, ref] = uses.split('@');
          if (refPinnedOwners.includes(path.split('/')[0])) {
            continue;
          }
          if (!/^[0-9a-f]{40}$/.test(ref ?? '')) {
            offenders.push(uses);
          }
        }
      }
      expect(offenders).toEqual([]);
    }
  );

  test.each(workflows.map((w) => [w.name, w]))(
    '%s scopes concurrency per job instead of per workflow when it can write',
    (_name, workflow) => {
      const jobs = Object.values(workflow.doc.jobs);
      if (!jobs.some(isWriterJob)) {
        return;
      }
      // A workflow-level cancellable group cancels the whole run, including a
      // release that has already started publishing.
      expect(workflow.doc.concurrency).toBeUndefined();
    }
  );

  test.each(workflows.map((w) => [w.name, w]))(
    '%s gives every job a concurrency group',
    (_name, workflow) => {
      const missing = Object.entries(workflow.doc.jobs)
        .filter(([, job]) => !isComparison(job) && !job.concurrency?.group)
        .map(([jobId]) => jobId);
      expect(missing).toEqual([]);
    }
  );

  test.each(workflows.map((w) => [w.name, w]))(
    '%s puts writer jobs in the shared non-cancellable group',
    (_name, workflow) => {
      for (const [jobId, job] of Object.entries(workflow.doc.jobs)) {
        if (!isWriterJob(job)) {
          continue;
        }
        expect(`${jobId}: ${job.concurrency.group}`).toBe(
          `${jobId}: ${WRITER_GROUP}`
        );
        expect(`${jobId}: ${job.concurrency['cancel-in-progress']}`).toBe(
          `${jobId}: false`
        );
        expect(job.concurrency.queue).toBe('max');
      }
    }
  );

  test.each(workflows.map((w) => [w.name, w]))(
    '%s preserves each push and ready check and cancels superseded PR commits',
    (_name, workflow) => {
      for (const [jobId, job] of Object.entries(workflow.doc.jobs)) {
        if (isWriterJob(job) || isComparison(job)) {
          continue;
        }
        if (workflow.name === 'pr-changes.yml' && jobId === 'compare') {
          expect(job.concurrency.group).toContain('github.run_id');
          expect(job.concurrency['cancel-in-progress']).toBe(false);
          continue;
        }
        const group = job.concurrency.group;
        expect(`${jobId}: ${group.startsWith('check-')}`).toBe(
          `${jobId}: true`
        );
        expect(group).toContain(
          "(github.event_name == 'pull_request' && github.event.action == 'synchronize' && 'latest')"
        );
        expect(group).toContain(
          "(github.event_name == 'push' && github.sha) || github.run_id"
        );
        expect(job.concurrency['cancel-in-progress']).toBe(
          "${{ github.event_name == 'pull_request' && github.event.action == 'synchronize' }}"
        );
        // Every matrix dimension must appear in the group, otherwise the matrix
        // entries share one group and cancel each other.
        for (const key of Object.keys(job.strategy?.matrix ?? {})) {
          if (key === 'include' || key === 'exclude') {
            continue;
          }
          expect(`${jobId}/${key}: ${group.includes(`matrix.${key}`)}`).toBe(
            `${jobId}/${key}: true`
          );
        }
      }
    }
  );

  test.each(workflows.filter(({ doc }) => 'pull_request' in doc.on))(
    '$name ignores placeholder-only PRs and gates each PR entry job on the pushed range',
    ({ doc }) => {
      const pr = doc.on.pull_request;
      if (!pr.paths) {
        expect(pr['paths-ignore']).toEqual(['**/.gitkeep']);
      }
      expect(isComparison(doc.jobs.changes)).toBe(true);
      expect(doc.jobs.changes.if).toBe(
        "github.event_name == 'pull_request' && github.event.action == 'synchronize'"
      );
      for (const [id, job] of Object.entries(doc.jobs)) {
        if (
          isComparison(job) ||
          isWriterJob(job) ||
          id === 'publish-preflight' ||
          Array.isArray(job.needs)
        ) {
          continue;
        }
        expect(job.needs).toBe('changes');
        expect(job.if).toContain(
          "!cancelled() && needs.changes.outputs.placeholder != 'true'"
        );
      }
    }
  );

  test.each(workflows.filter(({ doc }) => 'pull_request' in doc.on))(
    '$name rechecks the merge result when the pull request becomes ready',
    ({ doc }) => {
      expect(doc.on.pull_request.types).toContain('ready_for_review');
    }
  );

  test.each(
    workflows.filter(({ name }) => ['js.yml', 'rust.yml'].includes(name))
  )(
    '$name isolates publishing credentials from pull request validation',
    ({ doc }) => {
      const { lint, 'publish-preflight': preflight, release } = doc.jobs;
      expect(preflight.if).toContain("github.ref == 'refs/heads/main'");
      expect(preflight.if).not.toContain('pull_request');
      expect(preflight.permissions['id-token']).toBe('write');
      expect(lint.permissions?.['id-token']).toBeUndefined();
      expect(lint.needs).toContain('publish-preflight');
      expect(lint.if).toContain("needs.publish-preflight.result == 'success'");
      expect(release.needs).toContain('lint');
      expect(doc.on.workflow_dispatch.inputs.bump_type.default).toBe('patch');
    }
  );

  test.each(workflows.map((w) => [w.name, w]))(
    '%s gives every matrix job a name that distinguishes its entries',
    (_name, workflow) => {
      // Three Node entries in js.yml differed only by `node-version`, which was
      // missing from the name, so all three reported as "Test JavaScript (node
      // on ubuntu-latest)" and no branch rule could require a specific one.
      for (const [jobId, job] of Object.entries(workflow.doc.jobs)) {
        const matrix = job.strategy?.matrix;
        if (!matrix) {
          continue;
        }
        const keys = new Set(
          Object.keys(matrix).filter((k) => k !== 'include')
        );
        for (const entry of matrix.include ?? []) {
          Object.keys(entry).forEach((k) => keys.add(k));
        }
        const name = job.name ?? jobId;
        for (const key of keys) {
          expect(`${jobId}/${key}: ${name.includes(`matrix.${key}`)}`).toBe(
            `${jobId}/${key}: true`
          );
        }
      }
    }
  );
});

describe('workflow linting is itself wired into CI', () => {
  const lintWorkflow = workflows.find((w) => w.name === 'workflows.yml');

  test('actionlint runs from the Docker image that bundles shellcheck', () => {
    // A native actionlint binary without shellcheck on PATH skips every `run:`
    // check and still exits 0.
    const uses = Object.values(lintWorkflow.doc.jobs)
      .flatMap((job) => job.steps ?? [])
      .map((step) => step.uses)
      .filter(Boolean);
    expect(
      uses.some((u) => u.startsWith('docker://rhysd/actionlint@sha256:'))
    ).toBe(true);
  });

  test('zizmor runs with the repository policy at low confidence', () => {
    const step = Object.values(lintWorkflow.doc.jobs)
      .flatMap((job) => job.steps ?? [])
      .find((s) => (s.uses ?? '').startsWith('zizmorcore/zizmor-action@'));
    expect(step.with.config).toBe('.github/zizmor.yml');
    // `artipacked` -- a checkout that leaves the job token in .git/config -- is
    // a Low-confidence audit, so `medium` hides every one of them. That blind
    // spot is what made the JavaScript template ship 25 credential-persisting
    // checkouts while its audit reported three findings
    // (js-ai-driven-development-pipeline-template#160).
    expect(String(step.with['min-confidence'])).toBe('low');
    // The action's default input is `.`, which walks the whole tree and picks up
    // docs/case-studies/**/templates/**: verbatim archived copies of other
    // repositories' workflows, kept as evidence. Auditing those reported 30
    // findings in files that never run here and that a fix would falsify.
    expect(step.with.inputs).toBe('.github/workflows');
    // The local reproduction in the comment above the step must audit the same
    // way; it said `--min-confidence medium` while CI ran `low` (issue #216).
    const reproduction = lintWorkflow.text.match(
      /pipx run zizmor==[\d.]+ --config (\S+) \\\n\s*# +--min-confidence (\w+)/
    );
    expect(reproduction?.slice(1)).toEqual([
      step.with.config,
      String(step.with['min-confidence']),
    ]);
  });

  test.each(workflows.map((w) => [w.name, w]))(
    'every checkout in %s drops the token or says why it keeps it',
    (_name, workflow) => {
      // The counterpart of running zizmor at low confidence: a checkout either
      // sets persist-credentials: false, or is one of the writer jobs that
      // pushes with that credential and carries the suppression inline. A new
      // checkout that does neither fails here and in the audit.
      const lines = workflow.text.split('\n');
      lines.forEach((line, index) => {
        if (!/^\s*-\s+uses:\s*actions\/checkout@/.test(line)) {
          return;
        }
        if (line.includes('zizmor: ignore[artipacked]')) {
          return;
        }
        // The `with:` block of this step: everything indented deeper, up to the
        // next step or the end of the file.
        const indent = line.search(/\S/);
        const block = [];
        for (let i = index + 1; i < lines.length; i += 1) {
          const next = lines[i];
          if (next.trim() !== '' && next.search(/\S/) <= indent) {
            break;
          }
          block.push(next);
        }
        expect(`${workflow.name}:${index + 1} ${block.join('\n')}`).toContain(
          'persist-credentials: false'
        );
      });
    }
  );

  test('only the release jobs suppress artipacked', () => {
    // Six suppressions today, all in jobs that push to main or publish. The
    // count is asserted so adding one is a deliberate edit here rather than a
    // quiet copy-paste.
    const suppressions = workflows.flatMap((workflow) =>
      workflow.text
        .split('\n')
        .filter((line) => line.includes('zizmor: ignore[artipacked]'))
        .map(() => workflow.name)
    );
    expect(suppressions.length).toBe(6);
    expect(new Set(suppressions)).toEqual(new Set(['js.yml', 'rust.yml']));
  });

  test('the zizmor policy requires hash pins by default', () => {
    const policy = Bun.YAML.parse(
      readFileSync(join(repoRoot, '.github', 'zizmor.yml'), 'utf8')
    );
    expect(policy.rules['unpinned-uses'].config.policies['*']).toBe('hash-pin');
  });

  test('the lint workflow triggers on changes to .github', () => {
    const paths = lintWorkflow.doc.on.pull_request.paths;
    expect(paths.some((p) => p.startsWith('.github'))).toBe(true);
  });

  test('every workflow file is covered by these checks', () => {
    expect(workflows.map((w) => basename(w.name)).length).toBe(
      workflowFiles.length
    );
    expect(workflowFiles.length).toBeGreaterThanOrEqual(4);
  });
});

describe('benchmark baselines stay reproducible across package releases', () => {
  const benchmarks = workflows.find((w) => w.name === 'benchmarks.yml');

  test('the Rust baseline refreshes only its local package before running locked', () => {
    const baseline = benchmarks.doc.jobs.rust.steps.find(
      (step) => step.name === 'Benchmark the pull request base'
    );
    const refresh =
      'cargo update --manifest-path benchmarks/Cargo.toml -p command-stream';
    const runLocked =
      'cargo run --release --locked --manifest-path benchmarks/Cargo.toml';

    // The base lockfile may name the previous local package version and pin
    // third-party versions absent from the PR cache. Update the local package
    // with registry access, then run with the resulting lockfile.
    expect(baseline.run).toContain(refresh);
    expect(baseline.run.indexOf(refresh)).toBeLessThan(
      baseline.run.indexOf(runLocked)
    );
  });
});

describe('every shipped ecosystem is audited', () => {
  const security = workflows.find((w) => w.name === 'security.yml');
  const runs = Object.values(security.doc.jobs)
    .flatMap((job) => job.steps ?? [])
    .map((step) => step.run)
    .filter(Boolean)
    .join('\n');

  test('both JavaScript lockfiles are audited, not just one', () => {
    // package-lock.json and bun.lock resolve transitive versions
    // independently, so one can be clean while the other is not: they differed
    // by 8 high-severity advisories when this workflow was written.
    // npm audit cannot ignore a single advisory, so a wrapper runs it at the
    // same high-severity bar, minus the shared .github/audit-ignore.txt list.
    expect(runs).toContain('node ../.github/scripts/npm-audit.mjs');
    const wrapper = readFileSync(
      join(repoRoot, '.github/scripts/npm-audit.mjs'),
      'utf8'
    );
    expect(wrapper).toContain("['audit', '--package-lock-only', '--json']");
    expect(wrapper).toContain("new Set(['high', 'critical'])");
    expect(runs).toContain('bun audit --audit-level=high');
    expect(runs).toContain('../.github/audit-ignore.txt');
  });

  test('the Rust lockfile is audited', () => {
    expect(runs).toContain('cargo audit --deny warnings --file Cargo.lock');
    expect(runs).toContain(
      'cargo audit --deny warnings --file benchmarks/Cargo.lock'
    );
  });

  test('dependency review uses only the documented unpatched advisory exceptions', () => {
    const review = security.doc.jobs['dependency-review'].steps.find((step) =>
      step.uses?.startsWith('actions/dependency-review-action@')
    );
    const ignored = readFileSync(
      join(repoRoot, '.github/audit-ignore.txt'),
      'utf8'
    )
      .split('\n')
      .map((line) => line.replace(/#.*/, '').trim())
      .filter(Boolean);
    expect(
      (review.with['allow-ghsas'] ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    ).toEqual(ignored);
    expect(review.with['fail-on-severity']).toBe('high');
  });

  test('CodeQL covers both languages and the workflows', () => {
    const languages = security.doc.jobs.codeql.strategy.matrix.language;
    expect(languages).toContain('javascript-typescript');
    expect(languages).toContain('rust');
    expect(languages).toContain('actions');
  });

  test('CodeQL skips archived evidence but never shipped files', () => {
    const init = security.doc.jobs.codeql.steps.find((step) =>
      step.uses?.startsWith('github/codeql-action/init@')
    );
    const config = Bun.YAML.parse(
      readFileSync(join(repoRoot, init.with['config-file']), 'utf8')
    );
    // Archived copies of other repositories' files held 6 of the 26 open
    // alerts; fixing them would falsify the record (issue #216).
    expect(config['paths-ignore']).toContain('docs/case-studies');
    const shipped = JSON.parse(
      readFileSync(join(repoRoot, 'js/package.json'), 'utf8')
    ).files.map((entry) => `js/${entry.replace(/\/$/, '')}`);
    for (const ignored of config['paths-ignore']) {
      expect(
        shipped.filter(
          (entry) => entry === ignored || entry.startsWith(`${ignored}/`)
        )
      ).toEqual([]);
      expect(['src', 'scripts', '.github'].includes(ignored)).toBe(false);
    }
  });

  test('the working tree is scanned for committed credentials', () => {
    // Nothing looked for credentials in the tree: CodeQL does not, and the
    // audit jobs only read lockfiles (issue #199, best practice #11).
    expect(runs).toContain('secretlint');
    const policy = JSON.parse(
      readFileSync(join(repoRoot, '.secretlintrc.json'), 'utf8')
    );
    expect(policy.rules.map((rule) => rule.id)).toContain(
      '@secretlint/secretlint-rule-preset-recommend'
    );
    // The ignore list may exclude generated trees, never authored source.
    const ignored = readFileSync(join(repoRoot, '.secretlintignore'), 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    for (const pattern of ignored) {
      expect(
        `${pattern}: ${/^(node_modules|rust\/target|js\/(reports|coverage))\//.test(pattern)}`
      ).toBe(`${pattern}: true`);
    }
  });

  test('the security workflow is not narrowed by a paths filter', () => {
    // js.yml and rust.yml only run for their own language's files. The audits
    // and the secret scan have to see every change, so this workflow must stay
    // unfiltered -- a `paths:` here would let a credential in, say, a case
    // study reach main unscanned.
    expect(security.doc.on.pull_request?.paths).toBeUndefined();
  });

  test('the audits also run on a schedule', () => {
    // A new advisory lands against code that has not changed, so the
    // push/pull_request triggers alone would leave it unreported until the
    // next commit.
    expect(security.doc.on.schedule?.length).toBeGreaterThan(0);
  });
});

describe('the shipped quality gates are actually invoked', () => {
  const rust = workflows.find((w) => w.name === 'rust.yml');
  const rustRuns = Object.values(rust.doc.jobs)
    .flatMap((job) => job.steps ?? [])
    .map((step) => step.run)
    .filter(Boolean)
    .join('\n');

  // rust/scripts/ shipped four `check-*.rs` guards, but only the changelog one
  // was ever executed: the other three were referenced by no workflow, no
  // script and no document (issue #199). A gate nobody runs is a silent false
  // negative -- the pipeline reports "all checks passed" while the check does
  // not exist.
  test.each([
    ['check-changelog-fragment.rs'],
    ['check-version-modification.rs'],
    ['check-file-size.rs'],
    ['check-crate-size.rs'],
  ])('rust.yml runs %s', (script) => {
    expect(rustRuns).toContain(`rust-script rust/scripts/${script}`);
  });

  test('Rust provisions npm before running the cross-platform integration tests', () => {
    const { steps } = rust.doc.jobs.test;
    const setup = steps.findIndex((step) =>
      step.uses?.startsWith('actions/setup-node@')
    );
    const testStep = steps.findIndex((step) => step.name === 'Run tests');
    expect(setup).toBeGreaterThan(-1);
    expect(setup).toBeLessThan(testStep);
    expect(steps[setup].if).toBeUndefined();
    expect(steps[setup].with['node-version']).toBeTruthy();
  });

  test('every rust/scripts entry is invoked or a documented exception', () => {
    // Standalone entry points that this repository deliberately does not wire
    // up. They come from the Rust pipeline template, where separate workflow
    // steps call them; here the same work happens elsewhere.
    const unwired = new Map([
      // version-and-commit.rs does its own bumping (`Version::bump`) and its
      // own fragment collection (`collect_changelog`), so these two standalone
      // entry points would be a second implementation of the same steps.
      ['bump-version.rs', 'version-and-commit.rs does both steps itself'],
      ['collect-changelog.rs', 'version-and-commit.rs does both steps itself'],
      // The workflows select what runs with `on: paths:` filters instead of
      // computing a change matrix in a first job.
      ['detect-code-changes.rs', 'replaced by on: paths: filters'],
      // The release jobs set the bot identity inline, next to the commit they
      // are about to make.
      ['git-config.rs', 'release jobs configure git inline'],
    ]);

    const scriptDir = join(repoRoot, 'rust', 'scripts');
    const scripts = readdirSync(scriptDir).filter((n) => n.endsWith('.rs'));
    const sources = scripts.map((n) =>
      readFileSync(join(scriptDir, n), 'utf8')
    );
    const workflowText = workflows.map((w) => w.text).join('\n');

    for (const script of scripts) {
      const referenced =
        workflowText.includes(script) ||
        sources.some(
          (text, i) => scripts[i] !== script && text.includes(script)
        );
      expect(`${script}: ${referenced || unwired.has(script)}`).toBe(
        `${script}: true`
      );
    }
  });

  test('each Rust test job runs the doc tests once', () => {
    // `cargo test` already runs "Doc-tests command_stream"; a second
    // `cargo test --doc` step ran them twice on every OS (issue #216).
    expect(rustRuns).toContain('cargo test --all-features');
    expect(rustRuns).not.toContain('cargo test --doc');
  });

  test('both languages enforce a maximum file length', () => {
    // Principle #2 of the hive-mind CI/CD best practices. JavaScript gets this
    // from eslint; Rust had the script but no caller.
    const eslint = readFileSync(
      join(repoRoot, 'js', 'eslint.config.js'),
      'utf8'
    );
    expect(eslint).toContain("'max-lines': ['error', 1500]");
    expect(rustRuns).toContain('rust-script rust/scripts/check-file-size.rs');
  });
});

describe('checks validate the merge result, not a stale preview', () => {
  const simulation = '.github/scripts/simulate-fresh-merge.sh';

  // Best practice #7. A pull-request run checks out refs/pull/N/merge, computed
  // when the pull request was last synchronised; if main moved since, the checks
  // pass on a combination that will not exist after the merge.
  const simulationStep = (job) =>
    (job.steps ?? []).find((step) => (step.run ?? '').includes(simulation));

  /**
   * Jobs that run on pull requests and deliberately do not merge the base
   * branch first, with the reason. Anything not listed here has to simulate the
   * merge, so a new job cannot quietly go back to checking a stale preview.
   */
  const exempt = new Map([
    [
      'js.yml/changeset-check',
      'diffs base against head; a local merge changes neither side of that diff',
    ],
    ['rust.yml/changelog', 'same: the two guards it runs are diff-based'],
    ['js.yml/publish-preflight', 'uses publishing credentials only on main'],
    ['rust.yml/publish-preflight', 'uses publishing credentials only on main'],
    [
      'security.yml/codeql',
      'uploads results keyed to the checked-out commit, and GitHub rejects a commit it has never seen',
    ],
    [
      'security.yml/dependency-review',
      'compares two commit SHAs through the API and never reads the tree',
    ],
  ]);

  const pullRequestJobs = workflows
    .filter((workflow) => 'pull_request' in (workflow.doc.on ?? {}))
    .flatMap((workflow) =>
      Object.entries(workflow.doc.jobs)
        // Writers run on push and workflow_dispatch, never on a pull request.
        .filter(([, job]) => !isWriterJob(job))
        .map(([jobId, job]) => [`${workflow.name}/${jobId}`, job])
    );

  test('the exemption list has no stale entries', () => {
    const known = new Set(pullRequestJobs.map(([key]) => key));
    expect([...exempt.keys()].filter((key) => !known.has(key))).toEqual([]);
  });

  test.each(pullRequestJobs)(
    '%s merges the base branch before it checks anything',
    (key, job) => {
      if (exempt.has(key) || isComparison(job)) {
        return;
      }
      const steps = job.steps;
      const index = steps.indexOf(simulationStep(job));
      expect(`${key}: ${index !== -1}`).toBe(`${key}: true`);
      // Everything that inspects the tree has to come after the merge.
      const checkout = steps.findIndex((step) =>
        (step.uses ?? '').startsWith('actions/checkout@')
      );
      expect(checkout).toBeLessThan(index);
      expect(index).toBeLessThan(steps.length - 1);
    }
  );

  test.each(workflows.map((w) => [w.name, w]))(
    '%s only simulates a merge where it can work',
    (_name, workflow) => {
      for (const [jobId, job] of Object.entries(workflow.doc.jobs)) {
        const step = simulationStep(job);
        if (!step) {
          continue;
        }
        // `github.base_ref` is empty outside a pull request, and the merge
        // needs history a shallow checkout does not have.
        expect(`${jobId}: ${step.if}`).toBe(
          `${jobId}: github.event_name == 'pull_request'`
        );
        const checkout = job.steps.find((s) =>
          (s.uses ?? '').startsWith('actions/checkout@')
        );
        expect(`${jobId}: ${checkout.with['fetch-depth']}`).toBe(`${jobId}: 0`);
      }
    }
  );
});

describe('repository-wide checks are not hidden behind a paths filter', () => {
  // Every other workflow is scoped: js.yml to `js/**`, rust.yml to `rust/**`,
  // workflows.yml to `.github/**`. A pull request touching only `docs/**` used
  // to match none of them and ran nothing at all, and the formatter -- which
  // reads every tracked file -- only ran behind the `js/**` filter, so a
  // violation introduced in a workflow or a markdown file first turned red on
  // an unrelated JavaScript pull request.
  const quality = workflows.find((w) => w.name === 'quality.yml');

  test('the quality workflow exists and runs on every pull request', () => {
    expect(quality).toBeDefined();
    expect(quality.doc.on.pull_request?.paths).toBeUndefined();
    expect(quality.doc.on.push.paths).toBeUndefined();
  });

  test.each([
    ['format', 'bun run format:check'],
    ['docs', 'bun test js/tests/docs-validation.test.mjs'],
    ['hygiene', 'bun test js/tests/workflow-hygiene.test.mjs'],
  ])('the %s job runs %s', (jobId, command) => {
    const runs = (quality.doc.jobs[jobId].steps ?? [])
      .map((step) => step.run ?? '')
      .join('\n');
    expect(`${jobId}: ${runs.includes(command)}`).toBe(`${jobId}: true`);
  });

  test.each(workflows.map((w) => [w.name, w]))(
    '%s keeps push paths on PRs except for placeholders',
    (_name, workflow) => {
      // Two lists that drift apart mean a check runs on the pull request and
      // then not on the merge to main, or the other way round. Keeping them
      // equal is what makes a green pull request predict a green main.
      const on = workflow.doc.on ?? {};
      if (!on.push?.paths || !on.pull_request?.paths) {
        return;
      }
      expect(on.pull_request.paths).toEqual([...on.push.paths, '!**/.gitkeep']);
    }
  );

  test('every file eslint lints outside js/ triggers the lint job', () => {
    // ESLint's configuration sits at the repository root so that experiments/
    // and claude-profiles.mjs are inside the lint scope. js.yml's `paths:`
    // filter has to list them too, otherwise the lint job that would catch an
    // error in them does not start.
    const js = workflows.find((w) => w.name === 'js.yml');
    const patterns = js.doc.on.pull_request.paths;
    // execFileSync: with a shell, cmd.exe passes the quotes through to git on
    // Windows, the pattern matches nothing, and the empty line that leaves
    // behind is reported as an uncovered file.
    const linted = execFileSync('git', ['ls-files', '*.mjs', '*.js', '*.cjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean)
      .filter(
        (file) =>
          !file.startsWith('js/') &&
          !file.startsWith('dev/log/') &&
          // Mirrors the ignores in js/eslint.config.js: archived evidence.
          !/docs\/case-studies\/[^/]+\/(templates|data|log-excerpts)\//.test(
            file
          )
      );
    const uncovered = linted.filter(
      (file) =>
        !patterns.some((pattern) =>
          pattern.endsWith('/**')
            ? file.startsWith(pattern.slice(0, -2))
            : file === pattern
        )
    );
    expect(uncovered).toEqual([]);
  });

  test('the formatter is not confined to one language directory', () => {
    // js/package.json's format:check steps out of js/ on purpose; the ignore
    // rules that matter live in the repository-root .prettierignore.
    const scripts = JSON.parse(
      readFileSync(join(repoRoot, 'js', 'package.json'), 'utf8')
    ).scripts;
    expect(scripts['format:check']).toContain('cd ..');
  });
});

describe('external links are checked without gating pull requests', () => {
  // Best practice #12 names lychee. Both pipeline templates run it as a
  // pull-request gate; here that would have turned unrelated pull requests red,
  // because a run over this tree reports 20 errors and every one of them is a
  // link that is correct in the document and unreachable from a runner
  // (npmjs.com answers 403 to non-browser clients, GitHub serves the stargazers
  // list and /settings/ only to a signed-in session). So the check is split:
  // relative links -- the only ones a change here can break -- are resolved
  // offline on every pull request by docs-validation.test.mjs, and the network
  // is fetched on a schedule instead.
  const links = workflows.find((w) => w.name === 'links.yml');

  const lycheeStep = () =>
    Object.values(links.doc.jobs)
      .flatMap((job) => job.steps ?? [])
      .find((step) =>
        (step.uses ?? '').startsWith('lycheeverse/lychee-action')
      );

  test('the link workflow exists and runs lychee', () => {
    expect(links).toBeDefined();
    expect(lycheeStep()).toBeDefined();
  });

  test('it runs on a schedule and on demand, never on a pull request', () => {
    const on = links.doc.on ?? {};
    expect(on.schedule?.length).toBeGreaterThan(0);
    expect('workflow_dispatch' in on).toBe(true);
    // A third-party site going down is not a reason to block someone's merge,
    // and a red check nobody can fix from the branch is how a pipeline teaches
    // people to ignore red checks.
    expect('pull_request' in on).toBe(false);
    expect('push' in on).toBe(false);
  });

  test('a broken link fails the scheduled run', () => {
    // `fail: false` hands the verdict to the re-check step, which must run
    // even when an earlier step failed and must see lychee's exit code, or
    // the schedule reports success no matter what lychee found.
    const steps = Object.values(links.doc.jobs).flatMap((job) => job.steps);
    const recheck = steps[steps.indexOf(lycheeStep()) + 1];
    expect(lycheeStep().with.fail).toBe(false);
    expect(recheck.if).toBe('always()');
    expect(recheck.env.LYCHEE_EXIT_CODE).toBe(
      `\${{ steps.${lycheeStep().id}.outputs.exit_code }}`
    );
    expect(recheck.run).toBe(
      `node .github/scripts/recheck-transient-links.mjs ${lycheeStep().with.output}`
    );
  });

  test('github.com is throttled by the configuration lychee loads', () => {
    // A github.com page answered 503 in the 2026-09-28 run (#216). Spacing out
    // requests to the host makes that less likely; the Rust template does it.
    expect(String(lycheeStep().with.args)).toContain('--config lychee.toml');
    const config = readText(join(repoRoot, 'lychee.toml'));
    expect(config).toMatch(
      /\[hosts\."github\.com"\]\nconcurrency = 2\nrequest_interval = "1s"/
    );
  });

  test('archived copies of other repositories are excluded', () => {
    // Same trees docs-validation.test.mjs treats as archived: their links point
    // into the repository they were copied from. The archived hive-mind
    // best-practices document alone contributes five unfixable errors.
    const args = String(lycheeStep().with.args);
    expect(args).toContain('--exclude-path dev/log');
    expect(args).toContain('--exclude-path docs/case-studies');
  });

  test('every .lycheeignore entry is a valid regex with a stated reason', () => {
    // An ignore list is where a link checker goes to die: one uncommented line
    // and the next reader cannot tell a bot-walled host from a link somebody
    // gave up on.
    const lines = readFileSync(join(repoRoot, '.lycheeignore'), 'utf8').split(
      '\n'
    );
    const patterns = [];
    lines.forEach((line, index) => {
      const value = line.trim();
      if (!value || value.startsWith('#')) {
        return;
      }
      patterns.push(value);
      const previous = (lines[index - 1] ?? '').trim();
      expect(`${value}: ${previous.startsWith('#')}`).toBe(`${value}: true`);
      expect(() => new RegExp(value)).not.toThrow();
    });
    expect(patterns.length).toBeGreaterThan(0);
  });
});

describe('the release versioning step is exercised before a merge', () => {
  // Issue #216: the Changesets 3 upgrade passed every pull-request check and
  // then failed every release on main, because nothing before the merge ran
  // `changeset version` -- the only command that formats the changelog.
  const js = workflows.find((w) => w.name === 'js.yml');
  const runs = (job) => (job.steps ?? []).map((step) => step.run ?? '');

  test('release preparation can synchronize after a concurrent Rust release', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'release-sync-'));
    const git = (...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    try {
      mkdirSync(join(cwd, 'js', '.changeset'), { recursive: true });
      for (const name of ['shell', 'fy']) {
        writeFileSync(
          join(cwd, 'js', '.changeset', `${name}.md`),
          `---\n'command-stream': minor\n---\n\nAdd ${name}.\n`
        );
      }
      git('init', '-q');
      git('config', 'core.autocrlf', 'false');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.com');
      git('add', '.');
      git('commit', '-qm', 'pending JavaScript changesets');
      const base = git('rev-parse', 'HEAD');
      writeFileSync(join(cwd, 'rust-version'), '1.10.1\n');
      git('add', '.');
      git('commit', '-qm', 'concurrent Rust release');
      const remote = git('rev-parse', 'HEAD');
      git('update-ref', 'refs/remotes/origin/main', remote);
      git('reset', '--hard', base);

      const steps = runs(js.doc.jobs.release);
      const versionStep = steps.findIndex((run) =>
        run.includes('scripts/version-and-commit.mjs --mode changeset')
      );
      expect(versionStep).toBeGreaterThan(-1);
      for (const run of steps.slice(0, versionStep)) {
        if (run.includes('scripts/merge-changesets.mjs')) {
          execFileSync(
            process.execPath,
            [join(repoRoot, 'js', 'scripts', 'merge-changesets.mjs')],
            { cwd: join(cwd, 'js'), stdio: 'pipe' }
          );
        }
      }
      git('rebase', 'origin/main');
      expect(git('rev-parse', 'HEAD')).toBe(remote);
      expect(git('status', '--porcelain')).toBe('');

      const version = readText(
        join(repoRoot, 'js', 'scripts', 'version-and-commit.mjs')
      );
      const merge = version.indexOf('bun scripts/merge-changesets.mjs');
      expect(merge).toBeGreaterThan(version.indexOf('git rebase origin/main'));
      expect(merge).toBeLessThan(version.indexOf('bun run changeset:version'));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('the lint job dry-runs the versioning script after the fresh merge', () => {
    const steps = runs(js.doc.jobs.lint);
    const merge = steps.findIndex((run) =>
      run.includes('simulate-fresh-merge.sh')
    );
    const dryRun = steps.findIndex((run) =>
      run.includes('bun run changeset:version')
    );
    expect(merge).not.toBe(-1);
    expect(dryRun).toBeGreaterThan(merge);
  });

  test('the release job versions through the same script', () => {
    // A dry run of a different command would not protect the real one.
    const version = readFileSync(
      join(repoRoot, 'js', 'scripts', 'version-and-commit.mjs'),
      'utf8'
    );
    expect(runs(js.doc.jobs.release).join('\n')).toContain(
      'scripts/version-and-commit.mjs --mode changeset'
    );
    expect(version).toContain('bun run changeset:version');
  });
});
