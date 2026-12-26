import { describe, expect, spyOn, test } from 'bun:test';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  symlinkSync,
  rmSync,
} from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectDependencies,
  collectToolDependencies,
  checkDependencies,
  outdatedFailures,
  parseOutdated,
} from '../../scripts/check-dependencies.mjs';

const dependency = (version, extra = {}) => ({
  ecosystem: 'cargo',
  name: 'nix',
  version,
  file: 'rust/Cargo.toml',
  line: 4,
  ...extra,
});

describe('Rust lockfile freshness workflow', () => {
  // `changed` is the lockfile a mock `cargo update` rewrites, if any.
  for (const changed of ['', 'rust/Cargo.lock', 'rust/benchmarks/Cargo.lock']) {
    test.skipIf(process.platform === 'win32')(
      `checks both manifests without ripgrep or a dry run: ${changed || 'current'}`,
      () => {
        const root = mkdtempSync(join(tmpdir(), 'lockfile-freshness-'));
        try {
          const git = (...args) =>
            execFileSync('git', args, { cwd: root, encoding: 'utf8' });
          git('init', '--quiet');
          for (const lockfile of [
            'rust/Cargo.lock',
            'rust/benchmarks/Cargo.lock',
          ]) {
            mkdirSync(join(root, lockfile, '..'), { recursive: true });
            writeFileSync(join(root, lockfile), 'version = 4\n');
          }
          git('add', '.');
          git(
            '-c',
            'user.name=test',
            '-c',
            'user.email=test@example.invalid',
            'commit',
            '--quiet',
            '-m',
            'lockfiles'
          );
          const bin = join(root, 'bin');
          mkdirSync(bin);
          symlinkSync(
            execFileSync('which', ['git'], { encoding: 'utf8' }).trim(),
            join(bin, 'git')
          );
          const cargo = join(bin, 'cargo');
          // A dry run would print "warning: not updating lockfile due to dry run"
          // in every CI log, so the mock refuses it.
          writeFileSync(
            cargo,
            '#!/bin/bash\n' +
              'if [[ "$*" == *--dry-run* ]]; then echo "unexpected --dry-run" >&2; exit 2; fi\n' +
              'printf "    Updating crates.io index\\n"\n' +
              'if [[ -n "$MOCK_CHANGED" && "$*" == *"${MOCK_CHANGED%Cargo.lock}Cargo.toml"* ]]; then\n' +
              '  printf "    Updating example v1.0.0 -> v1.0.1\\n"\n' +
              '  printf "[[package]]\\n" >> "$MOCK_CHANGED"\n' +
              'fi\n'
          );
          chmodSync(cargo, 0o755);
          const workflow = readFileSync(
            new URL(
              '../../.github/workflows/dependencies.yml',
              import.meta.url
            ),
            'utf8'
          );
          const script = workflow
            .split(
              'name: Check Rust lockfiles have no compatible updates pending\n'
            )[1]
            .split('run: |\n')[1]
            .split('\n\n')[0]
            .split('\n')
            .map((line) => line.slice(10))
            .join('\n');
          const result = spawnSync('/bin/bash', ['-c', script], {
            cwd: root,
            env: {
              ...process.env,
              PATH: bin,
              GITHUB_EVENT_NAME: 'pull_request',
              MOCK_CHANGED: changed,
            },
            encoding: 'utf8',
            timeout: 10_000,
          });
          expect(result.error).toBeUndefined();
          expect(result.stderr).not.toContain('command not found');
          expect(result.stderr).not.toContain('unexpected --dry-run');
          expect(result.status).toBe(changed ? 1 : 0);
          if (changed) {
            expect(result.stdout).toContain(
              `${changed.replace('Cargo.lock', 'Cargo.toml')} has pending lockfile updates`
            );
            expect(result.stdout).toContain('+[[package]]');
            const push = spawnSync('/bin/bash', ['-c', script], {
              cwd: root,
              env: {
                ...process.env,
                PATH: bin,
                GITHUB_EVENT_NAME: 'push',
                MOCK_CHANGED: changed,
              },
              encoding: 'utf8',
              timeout: 10000,
            });
            expect(push.status).toBe(0);
            expect(push.stdout).toContain('::warning::');
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    );
  }
});

const registry =
  (latest, issueState = 'open') =>
  async (url) =>
    new URL(url).hostname === 'api.github.com'
      ? { state: issueState }
      : { crate: { max_stable_version: latest }, 'dist-tags': { latest } };

describe('dependency freshness', () => {
  test.each(['0.29', '^0.29.0', '=0.29.0'])(
    'rejects a stale declaration %s across semver ranges',
    async (version) => {
      const report = await checkDependencies([dependency(version)], {
        fetchJson: registry('0.31.3'),
      });
      expect(report.failures).toHaveLength(1);
      expect(report.failures[0]).toContain('rust/Cargo.toml:4');
      expect(report.failures[0]).toContain('0.31.3');
    }
  );

  test('accepts current caret and exact versions, including build metadata', async () => {
    for (const version of ['0.31.3', '^0.31.3', '=0.31.3', '0.31.3+metadata']) {
      const report = await checkDependencies([dependency(version)], {
        fetchJson: registry('0.31.3'),
      });
      expect(report.failures).toEqual([]);
    }
  });

  test('requires the newest stable and non-yanked crate in the public API major', async () => {
    const dep = collectDependencies().find(
      ({ ecosystem, name }) => ecosystem === 'cargo' && name === 'meta-language'
    );
    const fetchJson = async () => ({
      crate: { max_stable_version: '3.1.1' },
      versions: [
        { num: '3.1.1', yanked: false },
        { num: '2.3.2', yanked: false },
        { num: '2.5.0-rc.1', yanked: false },
        { num: '2.4.0', yanked: false },
        { num: '2.4.1', yanked: true },
      ],
    });
    const current = await checkDependencies([{ ...dep, version: '2.4.0' }], {
      fetchJson,
    });
    expect(current.failures).toEqual([]);
    const stale = await checkDependencies([{ ...dep, version: '2.3.2' }], {
      fetchJson,
    });
    expect(stale.failures[0]).toContain('latest 2.4.0');
  });

  test('uses npm latest, including scoped packages and development dependencies', async () => {
    const urls = [];
    const report = await checkDependencies(
      [dependency('0.8.17', { ecosystem: 'npm', name: '@types/shelljs' })],
      {
        fetchJson: async (url) => {
          urls.push(url);
          return { 'dist-tags': { latest: '0.10.0' } };
        },
      }
    );
    expect(report.failures).toHaveLength(1);
    expect(urls[0]).toContain('%40types%2Fshelljs');
  });

  test('requires the stable npm release rather than a newer prerelease', async () => {
    const report = await checkDependencies(
      [dependency('^1.2.0-beta.15', { ecosystem: 'npm', name: 'node-pty' })],
      { fetchJson: registry('1.1.0') }
    );
    expect(report.failures).toHaveLength(1);
  });

  test('checks the mandatory tree-sitter pin in the published fy dependency', async () => {
    const deps = collectDependencies();
    const parser = deps.find((dep) => dep.name === 'tree-sitter');
    const parent = deps.find(
      (dep) => dep.ecosystem === 'cargo' && dep.name === 'meta-language'
    );
    for (const req of ['=0.27.0', '^0.27', '=0.27.1']) {
      const report = await checkDependencies(
        [{ ...parser, version: '0.27.0' }],
        {
          fetchJson: async (url) => {
            if (url.endsWith('/tree-sitter')) {
              return { crate: { max_stable_version: '0.27.3' } };
            }
            expect(url).toEndWith(
              `/meta-language/${parent.version}/dependencies`
            );
            return {
              dependencies: [
                {
                  crate_id: 'tree-sitter',
                  kind: 'normal',
                  optional: false,
                  req,
                },
              ],
            };
          },
        }
      );
      expect(report.failures).toHaveLength(req === '=0.27.0' ? 0 : 1);
    }
  });

  test('allows a stale dependency only while its documented blocker is open', async () => {
    const dep = dependency('0.29', {
      blocker: 'https://github.com/link-foundation/command-stream/issues/204',
    });
    const open = await checkDependencies([dep], {
      fetchJson: registry('0.31.3'),
    });
    expect(open.failures).toEqual([]);
    expect(open.exemptions).toHaveLength(1);
    const closed = await checkDependencies([dep], {
      fetchJson: registry('0.31.3', 'closed'),
    });
    expect(closed.failures).toHaveLength(1);
  });

  test('sends the workflow token only to the blocker issue API', async () => {
    const originalToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'test-token';
    const fetch = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({ crate: { max_stable_version: '0.31.3' } })
      )
      .mockResolvedValueOnce(Response.json({ state: 'open' }));
    try {
      const report = await checkDependencies([
        dependency('0.29', {
          blocker:
            'https://github.com/link-foundation/meta-language/issues/197',
        }),
      ]);
      expect(report.failures).toEqual([]);
      expect(report.exemptions).toHaveLength(1);
      expect(fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
      expect(fetch.mock.calls[1][1].headers.Authorization).toBe(
        'Bearer test-token'
      );
    } finally {
      fetch.mockRestore();
      if (originalToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = originalToken;
      }
    }
  });

  test('fails closed on registry and blocker lookup errors', async () => {
    const report = await checkDependencies([dependency('0.31.3')], {
      fetchJson: async () => {
        throw new Error('HTTP 503');
      },
    });
    expect(report.failures[0]).toContain('HTTP 503');
    const malformed = await checkDependencies([dependency('0.31.3')], {
      fetchJson: async () => ({}),
    });
    expect(malformed.failures).toHaveLength(1);
    const blockerError = await checkDependencies(
      [
        dependency('0.29', {
          blocker:
            'https://github.com/link-foundation/command-stream/issues/204',
        }),
      ],
      {
        fetchJson: async (url) => {
          if (new URL(url).hostname === 'api.github.com') {
            throw new Error('HTTP 403');
          }
          return { crate: { max_stable_version: '0.31.3' } };
        },
      }
    );
    expect(blockerError.failures[0]).toContain('HTTP 403');
  });

  test('checks the npm publishing major against latest, not only npm 11', async () => {
    const dep = dependency('11', {
      ecosystem: 'npm',
      name: 'npm',
      majorOnly: true,
    });
    const report = await checkDependencies([dep], {
      fetchJson: registry('12.2.0'),
    });
    expect(report.failures).toHaveLength(1);
    const current = await checkDependencies([{ ...dep, version: '12' }], {
      fetchJson: registry('12.2.0'),
    });
    expect(current.failures).toEqual([]);
  });

  test('includes pinned CI installations and the npm publishing tool', () => {
    const deps = collectToolDependencies();
    expect(deps.some((dep) => dep.name === 'rust-script')).toBe(true);
    expect(deps.some((dep) => dep.name === 'cargo-audit')).toBe(true);
    expect(deps.some((dep) => dep.name === 'secretlint')).toBe(true);
    expect(deps.some((dep) => dep.name === 'npm' && dep.majorOnly)).toBe(true);
  });

  test('discovers runtime, development, peer, benchmark and embedded script dependencies', () => {
    const root = mkdtempSync(join(tmpdir(), 'dependency-freshness-'));
    try {
      for (const dir of ['js', 'rust/benchmarks', 'rust/scripts']) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      writeFileSync(
        join(root, 'js/package.json'),
        JSON.stringify({
          dependencies: { execa: '9.6.1' },
          devDependencies: { eslint: '^9.39.5' },
          peerDependencies: { '@xterm/headless': '^6.0.0' },
        })
      );
      writeFileSync(
        join(root, 'rust/Cargo.toml'),
        '[dependencies]\nnix = { version = "0.29" } # https://github.com/link-foundation/command-stream/issues/204\n[dev-dependencies]\ntempfile = "3.14"\n'
      );
      writeFileSync(
        join(root, 'rust/benchmarks/Cargo.toml'),
        '[dependencies]\ncommand-stream = { path = ".." }\njiff = "=1.0.1"\n'
      );
      writeFileSync(
        join(root, 'rust/scripts/release.rs'),
        '//! ```cargo\n//! [dependencies]\n//! ureq = "2"\n//! ```\nfn main() {}\n'
      );
      const deps = collectDependencies(root);
      expect(deps.map((dep) => dep.name).sort()).toEqual([
        '@xterm/headless',
        'eslint',
        'execa',
        'jiff',
        'nix',
        'tempfile',
        'ureq',
      ]);
      const nix = deps.find((dep) => dep.name === 'nix');
      expect(nix.line).toBe(2);
      expect(nix.blocker).toEndWith('/issues/204');
      expect(deps.find((dep) => dep.name === 'ureq').line).toBe(3);
      expect(deps.find((dep) => dep.name === 'execa').blocker).toBeUndefined();
      writeFileSync(
        join(root, 'js/dependency-blockers.json'),
        JSON.stringify({
          execa:
            'https://github.com/sindresorhus/execa/issues/1265: type error',
        })
      );
      expect(
        collectDependencies(root).find((dep) => dep.name === 'execa').blocker
      ).toBe('https://github.com/sindresorhus/execa/issues/1265');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the repository blocks npm packages only with issue links', () => {
    const blockers = JSON.parse(
      readFileSync(join(import.meta.dir, '../dependency-blockers.json'), 'utf8')
    );
    for (const note of Object.values(blockers)) {
      expect(note).toMatch(
        /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+: /
      );
    }
  });
});

describe('installed npm dependencies', () => {
  const row = (current, wanted, latest) => ({ current, wanted, latest });
  const blockers = {
    execa: 'https://github.com/sindresorhus/execa/issues/1265',
  };

  test('reports a newer release unless the package has a blocker', () => {
    const outdated = { execa: row('10.1.1', '10.1.1', '10.2.0') };
    expect(outdatedFailures(outdated)).toHaveLength(1);
    expect(outdatedFailures(outdated, blockers)).toEqual([]);
  });

  test('requires the current cross-spawn release in the manifest and lockfile', async () => {
    const dep = collectDependencies().find(
      ({ name }) => name === 'cross-spawn'
    );
    const fetchJson = async (url) => {
      expect(url).toBe('https://registry.npmjs.org/cross-spawn/latest');
      return { version: '8.0.0' };
    };
    const stale = await checkDependencies([{ ...dep, version: '^7.1.3' }], {
      fetchJson,
    });
    expect(stale.failures).toHaveLength(1);
    const current = await checkDependencies([{ ...dep, version: '^8.0.0' }], {
      fetchJson,
    });
    expect(current.failures).toEqual([]);
    expect(
      outdatedFailures({ 'cross-spawn': row('7.1.3', '7.1.3', '8.0.0') })
    ).toHaveLength(1);
    expect(
      outdatedFailures({ 'cross-spawn': row('8.0.0', '8.0.0', '8.0.0') })
    ).toEqual([]);
  });

  test('fails closed when npm reports an error instead of packages', () => {
    const error = { error: { code: 'ENOTFOUND', summary: 'getaddrinfo' } };
    expect(outdatedFailures(error, blockers)).toEqual([
      'npm outdated: getaddrinfo',
    ]);
    expect(
      outdatedFailures({ execa: { current: '10.1.1' } }, blockers)
    ).toHaveLength(1);
  });

  test('a blocker never excuses a lockfile behind its declaration', () => {
    const outdated = {
      execa: row('10.1.0', '10.1.1', '10.2.0'),
      eslint: row(undefined, '10.13.0', '10.13.0'),
    };
    expect(outdatedFailures(outdated, blockers)).toEqual([
      'js/package.json (execa): installed 10.1.0, wanted 10.1.1, latest 10.2.0',
      'js/package.json (eslint): installed nothing, wanted 10.13.0, latest 10.13.0',
    ]);
  });
});

test('push reports registry drift but still rejects registry failures', async () => {
  const advisories = [];
  const dep = { ...dependency('^3.10.2'), ecosystem: 'npm', name: 'prettier' };
  const fetchJson = registry('3.10.3');
  expect((await checkDependencies([dep], { fetchJson })).failures).toHaveLength(
    1
  );
  expect(
    (await checkDependencies([dep], { fetchJson, advisories })).failures
  ).toEqual([]);
  expect(advisories).toHaveLength(1);
  const failed = await checkDependencies([dep], {
    fetchJson: async () => ({}),
    advisories,
  });
  expect(failed.failures).toHaveLength(1);
});

test('npm failure with an empty report cannot pass as current', () => {
  for (const stdout of ['', '{}', '[]', 'null']) {
    expect(() => parseOutdated({ status: 1, stdout })).toThrow();
  }
  expect(parseOutdated({ status: 0, stdout: '{}' })).toEqual({});
  expect(
    outdatedFailures({ pkg: { latest: '1.0.0', wanted: '1.0.0' } }, {}, [])
  ).toHaveLength(1);
});
