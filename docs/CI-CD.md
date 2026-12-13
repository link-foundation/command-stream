# CI/CD

The workflow policy tests in `js/tests/workflow-hygiene.test.mjs` and
`js/tests/repository-layout.test.mjs` check the repository's CI invariants.

## Workflows

| Workflow           | Runs on                                            | Jobs                                                                                                                    |
| ------------------ | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `js.yml`           | push to `main`, pull request, dispatch             | npm preflight, changesets, lint, Bun/Node tests, process trees, production installs, Deno CDN, release and changeset PR |
| `rust.yml`         | push to `main`, pull request, dispatch             | crates.io preflight, changelog fragments, lint, test, release scripts, package build, release and changelog PR          |
| `parity.yml`       | pull request                                       | JS/Rust source parity, executable feature parity, generated documentation                                               |
| `workflows.yml`    | push to `main`, pull request, dispatch             | actionlint, zizmor                                                                                                      |
| `security.yml`     | push to `main`, pull request, **weekly**, dispatch | CodeQL, dependency review, npm/bun/cargo audit, secret scan                                                             |
| `quality.yml`      | push to `main`, pull request, dispatch             | formatting of every tracked file, documentation validation, workflow invariants                                         |
| `links.yml`        | **weekly**, dispatch                               | external link check (lychee)                                                                                            |
| `benchmarks.yml`   | push to `main`, pull request, dispatch             | JavaScript and Rust benchmark smoke checks and artifacts                                                                |
| `bun-shell.yml`    | push to `main`, pull request, dispatch             | Bun Shell reference and cross-runtime port conformance                                                                  |
| `dependencies.yml` | push to `main`, pull request, weekly, dispatch     | direct dependency freshness                                                                                             |
| `docs.yml`         | push to `main`, dispatch                           | verify and deploy the feature documentation website                                                                     |

Package and feature workflows filter paths to the files they read. Repository
quality and parity checks cover every pull request. External link checks run
separately so third-party availability cannot block unrelated pull requests.

To enable the repository's pre-commit hooks, run `cd js && bun run setup:hooks`
once after installing the development dependencies. The published package has
no hook-install lifecycle script.

For a Bun Shell conformance investigation, enable `trace_subprocess` in the
manual workflow. It logs the phase of slow subprocesses and adds Node/Bun
warning stack traces.

The production-install matrix tests local and global installs with scripts
enabled and disabled. It verifies `--omit=optional` in a local prefix and
asserts that `node-pty` cannot be resolved. npm currently installs the optional
package anyway for global tarball installs. Set `CI_SCRIPTS_DEBUG=true` to see
lifecycle command output in the production-install logs. See [npm/cli #8284](https://github.com/npm/cli/issues/8284).

## Invariants

- **Warnings are errors.** `eslint --max-warnings 0`; `RUSTFLAGS`/`RUSTDOCFLAGS`
  are `-Dwarnings` and clippy runs with `-- -D warnings`, because `RUSTFLAGS`
  does not reach clippy's own lints. `cargo doc --no-deps` catches the
  rustdoc-only lints that neither clippy nor `cargo test --doc` reports.
- **actionlint runs from `docker://rhysd/actionlint`,** not from a bare binary.
  The Docker image bundles shellcheck and pyflakes; a binary without shellcheck
  on `PATH` silently skips every `run:` block and still exits 0.
- **zizmor runs at `--min-confidence low`, not `medium`.** `artipacked` — a
  checkout that leaves the job token in `.git/config` — is a Low-confidence
  audit, so `medium` hides every one of them. At `low` a checkout either sets
  `persist-credentials: false` or is one of the six release jobs that pushes
  with that credential and says so inline; the hygiene test asserts both, and
  the suppression count, so a seventh cannot appear by copy-paste.
- **zizmor audits `.github/workflows` only.** Its default input is `.`, which
  also collects the archived copies of other repositories' workflows under
  `docs/case-studies/**/templates/**`. Those never run here.
- **No secret is declared in a workflow-level `env:`.** That block is inherited
  by every job in the file, including the ones that compile pull-request code.
  Publishing credentials belong on the publishing job.
- **PR synchronize events can cancel superseded checks.** Ready-for-review,
  pushes and dispatches have separate groups. Release writers and Pages share
  `main-writer-${{ github.repository }}-main` with `queue: max` so a third writer
  can wait behind two others.
- **A release starts from tested package inputs.** Before fetching newer inputs
  into the checkout, both package writers compare the candidate against the SHA
  tested by the workflow. If source or dependencies changed, use the workflow for
  the newer `main` commit. A retry allows the metadata-only version commit
  produced by release automation. The guard checks manifest and lock contents
  for changes beyond the package version. npm publishes from the verified
  checkout.
- **Release jobs gate on `!cancelled()`, not `always()`.** A job with `needs:`
  is skipped when a dependency is skipped, and _any_ non-`success()` condition
  lifts that — so `always()` adds nothing except the risk of running after a
  real failure.
- **The Deno CDN job always executes the checkout over HTTP with real esm.sh
  dependencies.** It also imports the immutable branch commit through esm.sh's
  GitHub builder. If that exact import returns HTTP 500, a separate request must
  confirm `mkdir /esm/npm/.install-<digits>: no space left on device` before a
  pull request can skip only the hosted compilation probe with a warning.
  Dependency failures, other HTTP errors, compiler errors and runtime failures
  remain fatal. Pushes to `main`, manual dispatches and local runs remain fatal
  even for the confirmed storage outage, and print the required manual action:
  ask the esm.sh operator to free storage under `/esm/npm`, then rerun the Deno
  CDN job. No credentials are needed for the mandatory checkout probe. Regression
  coverage lives in `js/tests/deno-cdn-hosted.test.mjs`.
- **A pull-request job that reads the tree merges the base branch first.**
  A pull-request run checks out `refs/pull/N/merge`, computed when the branch
  was last synchronised; if `main` moved since, the checks pass on a combination
  that will not exist after the merge.
  `.github/scripts/simulate-fresh-merge.sh` closes that window and turns a merge
  conflict into a clear failure. Five jobs are exempt, each with the reason
  recorded next to it and in the hygiene test: `changeset-check`, the Rust
  changelog checks and `parity` are diff-based, `dependency-review` compares two
  SHAs through the API, and CodeQL uploads results keyed to the checked-out
  commit — GitHub rejects a merge commit created on the runner.
- **A workflow's `push:` and `pull_request:` path filters are identical.** Two
  lists that drift mean a check runs on the pull request and then not on the
  merge to `main`, or the reverse, so a green pull request stops predicting a
  green `main`.
- **Every quality gate that ships is invoked.** `rust/scripts/` held a
  file-size, a crate-size and a version-modification check that no workflow ran;
  the hygiene test now fails when a script under `rust/scripts/` is neither
  referenced by a workflow nor listed as deliberately unwired.
- **The tree is scanned for committed credentials.** secretlint runs over every
  file on each pull request; `.secretlintrc.json` holds the rule set and
  `.secretlintignore` only the generated trees. Neither CodeQL nor the audit
  jobs look for secrets.
- **Documentation is validated like code.** `js/tests/docs-validation.test.mjs`
  enforces a 2500-line ceiling, resolves every relative link, and checks that
  the documents other automation points readers at still carry their sections.
  External links are deliberately out of scope for that test; they are checked
  separately, below.
- **External links are checked weekly, not on pull requests.** Both pipeline
  templates run lychee as a pull-request gate. The same job here reports 20
  errors on an unmodified tree, and all 20 are links that are correct in the
  document and unreachable from a runner: npmjs.com answers `403` to any
  non-browser client, and GitHub serves the stargazers list and the `/settings/`
  pages only to a signed-in session. So the check is split by who can break the
  link. Relative links — the only ones a change here can break — are resolved
  offline on every pull request; the network is fetched by `links.yml` on a
  schedule, where a failure means a link that used to work has stopped working
  and blocks no merge. `.lycheeignore` carries the known-unreachable URLs, one
  commented entry each, and the hygiene test rejects an uncommented one.
- **The duplication gate has a threshold just above the current measurement.**
  jscpd's `format` is the list of _languages_ to analyse, not the reporter; it
  read `"console"`, matched no file and passed in under a millisecond. With the
  language list corrected the tree measures 4.84 % of lines and 5.55 % of tokens
  duplicated, so the threshold is `6`: high enough not to fail on code that was
  already there, low enough that adding duplication fails the job.
  `js/tests/duplication-check.test.mjs` pins both the language list and the
  threshold range.
- **Every network dependency of the release scripts loads with a deadline and a
  retry.** The scripts carry no `package.json` dependencies: they fetch `use-m`
  from `https://unpkg.com/use-m/use.js` and eval it. Done inline, at module
  scope, that load has no deadline, no retry and no diagnostics, so a CDN blip
  killed the script during module initialisation — before its first log line and
  before anything reached `GITHUB_OUTPUT` — and the job reported a publish
  defect. `js/scripts/use-m-loader.mjs` is the single loader: a 15 s deadline per
  attempt, three attempts with exponential backoff, the HTTP status checked
  before the eval (an error page is HTML, and eval-ing HTML blames this
  repository for `Unexpected token '<'`), and a final error naming the URL, the
  attempts and the cause. Every caller uses it — the eleven release scripts and
  the `claude-profiles.mjs` CLI — and `js/tests/use-m-loader.test.mjs` scans the
  whole tree to assert that nothing fetches use.js inline again.
- **Lint and format configuration lives at the repository root.** eslint and
  prettier treat the directory holding their config as the project base path;
  while these files lived in `js/`, root-level JavaScript was outside that path
  and silently unlintable. `js/eslint.config.js` remains the rule set the root
  copies re-export, and `js.yml`'s trigger lists the root-level files eslint
  reaches (`eslint.config.js`, `claude-profiles.mjs`, `experiments/**`) so a
  lint error in them cannot first surface on an unrelated pull request.

## Required repository settings

Two things a workflow cannot configure. Both are open:

### Branch protection on `main`

`GET /repos/link-foundation/command-stream/branches/main/protection` returns
`404 Branch not protected` and the ruleset list is empty, so a pull request with
red checks can still be merged. Protect `main` and mark the lint, test and
security jobs as required.

### Dependency graph

`actions/dependency-review-action` needs the dependency graph, which is off for
this repository — the API reports no `dependency_graph` key and a `PATCH` to
enable it has no effect, so it is controlled at the organisation level. Enable
it at
<https://github.com/link-foundation/command-stream/settings/security_analysis>.

Until then the job probes the compare endpoint and skips with a warning rather
than failing on every pull request; it starts reviewing on its own once the
graph is on. Any other API status still fails the job. The npm, bun and cargo
audit jobs cover the committed lockfiles in the meantime.

## Debugging a failed run

The release scripts keep their tracing in the code with the default state
switched off, so a run that failed can be re-run with the tracing on and no code
change. Any of these enables it:

- `CI_SCRIPTS_DEBUG=1` — the local switch, e.g.
  `CI_SCRIPTS_DEBUG=1 bun js/scripts/check-release-needed.mjs`;
- `RUNNER_DEBUG=1` — set by GitHub's **Re-run all jobs with debug logging**;
- `ACTIONS_STEP_DEBUG=true` — the secret-gated workflow debug switch.

Every line is prefixed with `::debug::`, so Actions renders it in the
collapsible debug stream and the main log stays readable. What it reports: the
publish, registry-verification and resolved-package decisions in
`publish-to-npm.mjs`, and one line per use-m load attempt including the URL and
the failure that caused a retry. `js/scripts/debug-print.mjs` is the
helper; it never throws, because tracing must not be the reason a script fails
(Deno denies `process.env` without `--allow-env`, and the denial surfaces on the
property read itself).

## Releasing

JavaScript uses changesets: add a `js/.changeset/*.md` entry describing the
change and its bump type, or the `Check for JavaScript changesets` job fails.
Rust uses changelog fragments: add `rust/changelog.d/YYYYMMDD_HHMMSS_*.md` with
`bump:` frontmatter, or `Rust changelog fragment check` fails.

`js/scripts/publish-retry.mjs` treats an "already published" registry error as
success, including npm's E409 `Cannot publish over previously staged version` —
a slow-propagating publish used to be reported as a failed release even though
the version was live.
