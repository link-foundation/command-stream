// Compare every maintained package's declarations with the registry's latest
// stable release. Rust-script's embedded Cargo manifests count too.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const issuePattern =
  /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/;
const sections = ['dependencies', 'dev-dependencies', 'build-dependencies'];
// The fy API accepts and returns meta-language 2.x types.
const cargoCompatibilityMajors = new Map([['meta-language', 2]]);

function cargoDependencies(text, file) {
  const manifest = Bun.TOML.parse(text);
  const result = [];
  const lines = text.split('\n');
  const usedLines = new Set();
  const tables = [manifest, ...Object.values(manifest.target ?? {})];
  for (const table of tables) {
    for (const section of sections) {
      for (const [alias, value] of Object.entries(table[section] ?? {})) {
        if (value.path) {
          continue;
        }
        const version = typeof value === 'string' ? value : value.version;
        const line = lines.findIndex(
          (row, index) =>
            !usedLines.has(index) &&
            row.split('=')[0].trim().replace(/^"|"$/g, '') === alias
        );
        usedLines.add(line);
        const name = value.package ?? alias;
        result.push({
          ecosystem: 'cargo',
          name,
          version,
          compatibilityMajor: cargoCompatibilityMajors.get(name),
          ...(name === 'tree-sitter' && {
            metaLanguageVersion: table[section]['meta-language']?.version,
          }),
          file,
          line: line + 1,
          blocker: lines[line]?.split('#')[1]?.match(issuePattern)?.[0],
        });
      }
    }
  }
  return result;
}

/**
 * JSON has no comments, so npm blockers live in `js/dependency-blockers.json`,
 * which maps a package name to an issue URL and explanation.
 */
export function npmBlockers(root = repoRoot) {
  const file = join(root, 'js/dependency-blockers.json');
  if (!existsSync(file)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(JSON.parse(readFileSync(file, 'utf8'))).map(
      ([name, note]) => [name, String(note).match(issuePattern)?.[0]]
    )
  );
}

/** Collect direct package and development dependencies without network access. */
export function collectDependencies(root = repoRoot) {
  const deps = [];
  const npmFile = 'js/package.json';
  const npmText = readFileSync(join(root, npmFile), 'utf8');
  const npm = JSON.parse(npmText);
  const blockers = npmBlockers(root);
  for (const section of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    for (const [name, version] of Object.entries(npm[section] ?? {})) {
      deps.push({
        ecosystem: 'npm',
        name,
        version,
        file: npmFile,
        line:
          npmText.split('\n').findIndex((row) => row.includes(`"${name}"`)) + 1,
        blocker: blockers[name],
      });
    }
  }
  for (const file of ['rust/Cargo.toml', 'rust/benchmarks/Cargo.toml']) {
    deps.push(
      ...cargoDependencies(readFileSync(join(root, file), 'utf8'), file)
    );
  }
  for (const name of readdirSync(join(root, 'rust/scripts')).sort()) {
    if (!name.endsWith('.rs')) {
      continue;
    }
    const file = `rust/scripts/${name}`;
    let inManifest = false;
    const text = readFileSync(join(root, file), 'utf8')
      .split('\n')
      .map((row) => {
        if (row === '//! ```cargo') {
          inManifest = true;
          return '';
        }
        if (row === '//! ```') {
          inManifest = false;
          return '';
        }
        return inManifest ? row.replace(/^\/\/! ?/, '') : '';
      })
      .join('\n');
    deps.push(...cargoDependencies(text, file));
  }
  return deps;
}

/** CI tools with explicit package versions are dependencies as well. */
export function collectToolDependencies(root = repoRoot) {
  const deps = [];
  for (const name of readdirSync(join(root, '.github/workflows')).sort()) {
    const file = `.github/workflows/${name}`;
    const lines = readFileSync(join(root, file), 'utf8').split('\n');
    for (const [index, row] of lines.entries()) {
      const cargo = row.match(/cargo install ([\w-]+) --version ([\w.+-]+)/);
      const cargoTool = row.match(/tool: ([\w-]+)@([\w.+-]+)/);
      const npm = row.match(/-p ([@\w/.-]+)@([\d.]+)/);
      const match = cargo ?? cargoTool ?? npm;
      if (match) {
        deps.push({
          ecosystem: cargo || cargoTool ? 'cargo' : 'npm',
          name: match[1],
          version: match[2],
          file,
          line: index + 1,
          blocker: row.split('#')[1]?.match(issuePattern)?.[0],
        });
      }
    }
  }
  const file = 'js/scripts/setup-npm.mjs';
  const lines = readFileSync(join(root, file), 'utf8').split('\n');
  const index = lines.findIndex((row) =>
    row.includes('export const NPM_TARGET_MAJOR =')
  );
  deps.push({
    ecosystem: 'npm',
    name: 'npm',
    version: lines[index].match(/= (\d+)/)[1],
    majorOnly: true,
    file,
    line: index + 1,
  });
  return deps;
}

async function fetchJson(url) {
  const headers = { 'User-Agent': 'command-stream-dependency-freshness' };
  if (
    new URL(url).origin === 'https://api.github.com' &&
    process.env.GITHUB_TOKEN
  ) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }
  return response.json();
}

function latestCargoVersion(data, compatibilityMajor) {
  if (compatibilityMajor === undefined) {
    return data.crate?.max_stable_version;
  }
  return data.versions
    ?.filter(
      ({ num, yanked }) =>
        !yanked &&
        /^\d+\.\d+\.\d+(?:\+.+)?$/.test(num) &&
        Number(num.split('.')[0]) === compatibilityMajor
    )
    .map(({ num }) => num)
    .sort(Bun.semver.order)
    .at(-1);
}

async function checkOne(dep, getJson, report, drift) {
  const location = `${dep.file}:${dep.line} (${dep.name})`;
  try {
    const url =
      dep.ecosystem === 'npm'
        ? `https://registry.npmjs.org/${encodeURIComponent(dep.name)}/latest`
        : `https://crates.io/api/v1/crates/${dep.name}`;
    const data = await getJson(url);
    const latest =
      dep.ecosystem === 'npm'
        ? (data.version ?? data['dist-tags']?.latest)
        : latestCargoVersion(data, dep.compatibilityMajor);
    if (!latest || typeof dep.version !== 'string') {
      throw new Error(
        'Missing registry version or unsupported dependency declaration'
      );
    }
    // Require an up-to-date lower bound as well as an up-to-date lockfile.
    // This also catches a new major release outside a caret range, which
    // `cargo update` alone cannot fix. Build metadata is not precedence.
    const declared = dep.version.replace(/^[~^=\s]+/, '').split('+')[0];
    if (
      declared === (dep.majorOnly ? latest.split('.')[0] : latest.split('+')[0])
    ) {
      return;
    }
    // The public fy API uses meta-language 2.x. Cargo cannot resolve a
    // newer tree-sitter patch alongside its exact requirement. Verify the
    // published pin so a relaxed or changed requirement exposes drift.
    if (dep.metaLanguageVersion) {
      const parent = `meta-language/${dep.metaLanguageVersion}`;
      const { dependencies } = await getJson(
        `https://crates.io/api/v1/crates/${parent}/dependencies`
      );
      if (
        dependencies.some(
          (row) =>
            row.crate_id === dep.name &&
            row.kind === 'normal' &&
            !row.optional &&
            row.req === `=${declared}`
        )
      ) {
        report.exemptions.push(`${location}: ${declared} pinned by ${parent}`);
        return;
      }
    }
    if (dep.blocker) {
      const [, owner, repo, number] = dep.blocker.match(issuePattern);
      const issue = await getJson(
        `https://api.github.com/repos/${owner}/${repo}/issues/${number}`
      );
      if (issue.state === 'open' && !issue.pull_request) {
        report.exemptions.push(
          `${location}: ${dep.version} blocked by ${dep.blocker}`
        );
        return;
      }
    }
    drift.push(`${location}: declared ${dep.version}, latest ${latest}`);
  } catch (error) {
    report.failures.push(`${location}: ${error.message}`);
  }
}

/** Network failures and closed or invalid blocker issues fail the check. */
export async function checkDependencies(deps, options = {}) {
  const cache = new Map();
  const getJson = (url) => {
    if (!cache.has(url)) {
      cache.set(url, (options.fetchJson ?? fetchJson)(url));
    }
    return cache.get(url);
  };
  const report = { failures: [], exemptions: [] };
  const drift = options.advisories ?? report.failures;
  // Bound registry concurrency and share metadata for repeated script deps.
  for (let index = 0; index < deps.length; index += 5) {
    await Promise.all(
      deps
        .slice(index, index + 5)
        .map((dep) => checkOne(dep, getJson, report, drift))
    );
  }
  return report;
}

function checkInstalledRow(name, row, blocked, failures, advisories) {
  const { current, wanted, latest } = row ?? {};
  const valid = [current, wanted, latest].every(
    (value) => typeof value === 'string' && value.length
  );
  if (valid && current === wanted && (wanted === latest || blocked)) {
    return;
  }
  const target = valid && !blocked && advisories ? advisories : failures;
  target.push(
    `js/package.json (${name}): installed ${current ?? 'nothing'}, wanted ${wanted}, latest ${latest}`
  );
}

/**
 * Failures in `npm outdated --json` output. The lockfile must always match the
 * declaration. The declaration check validates any open blocker issue.
 * Errors and rows without a latest version fail as well.
 */
export function outdatedFailures(outdated, blockers = {}, advisories) {
  if (outdated.error) {
    return [`npm outdated: ${outdated.error.summary ?? outdated.error.code}`];
  }
  const failures = [];
  for (const [name, entry] of Object.entries(outdated)) {
    const rows = Array.isArray(entry) ? entry : [entry];
    if (!rows.length) {
      failures.push(`npm outdated: empty report for ${name}`);
    }
    for (const row of rows) {
      checkInstalledRow(name, row, blockers[name], failures, advisories);
    }
  }
  return failures;
}

// Exit 1 is also npm's error status. Only accept it with a package report.
export function parseOutdated(run) {
  if (run.error || ![0, 1].includes(run.status)) {
    throw run.error ?? new Error(run.stderr);
  }
  const data = JSON.parse(run.stdout);
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    (run.status === 1 && !Object.keys(data).length)
  ) {
    throw new Error(run.stderr || 'Invalid npm outdated report');
  }
  return data;
}

function checkInstalledNpm(advisories) {
  // `npm outdated` exits with 1 whenever it lists a package; read its JSON.
  const run = spawnSync('npm', ['outdated', '--json'], {
    cwd: join(repoRoot, 'js'),
    encoding: 'utf8',
  });
  const blockers = npmBlockers();
  const outdated = parseOutdated(run);
  for (const [name, entry] of Object.entries(outdated)) {
    if (blockers[name]) {
      console.log(
        `Blocker: js/package.json (${name}): latest ${[entry].flat()[0].latest} blocked by ${blockers[name]}`
      );
    }
  }
  const failures = outdatedFailures(outdated, blockers, advisories);
  for (const failure of failures) {
    console.error(failure);
  }
  console.log(
    `Checked installed JavaScript dependencies; ${failures.length} outdated.`
  );
  process.exitCode = failures.length ? 1 : 0;
}

// Upstream releases after merge are advisory on push only. Registry errors
// and invalid reports always fail, including on the default branch.
const advisories = process.env.GITHUB_EVENT_NAME === 'push' ? [] : undefined;
if (import.meta.main && process.argv.includes('--installed-npm')) {
  checkInstalledNpm(advisories);
} else if (import.meta.main) {
  const deps = [...collectDependencies(), ...collectToolDependencies()];
  const report = await checkDependencies(deps, { advisories });
  for (const exemption of report.exemptions) {
    console.log(`Blocker: ${exemption}`);
  }
  for (const failure of report.failures) {
    console.error(failure);
  }
  console.log(
    `Checked ${deps.length} direct dependencies; ${report.failures.length} stale or unverifiable.`
  );
  process.exitCode = report.failures.length ? 1 : 0;
}
if (import.meta.main && advisories?.length) {
  console.log(
    `::warning::${advisories.length} upstream updates available. Refresh dependencies in a pull request.`
  );
  for (const update of advisories) {
    console.log(update);
  }
}
