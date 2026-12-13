import { test, expect } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  stageReleaseMetadata,
  pushWithRetry,
  commitReleaseVersion,
} from '../scripts/release-git.mjs';

// Writers use Bash on Linux. No registry, server, or real release is involved.
test.skipIf(process.platform === 'win32')(
  'release revision guard rejects untested inputs and allows a metadata-only release retry',
  () => {
    const cwd = mkdtempSync(join(tmpdir(), 'release-revision-'));
    const script = fileURLToPath(
      new URL(
        '../../.github/scripts/check-release-revision.sh',
        import.meta.url
      )
    );
    const git = (...args) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const write = (path, content) => writeFileSync(join(cwd, path), content);
    const bot =
      'github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>';
    const cargo = (version) =>
      `[package]\nname = "command-stream"\nversion = "${version}"\n`;
    const npmLock = (version, dependency) =>
      JSON.stringify({
        version,
        packages: {
          '': { version },
          'node_modules/lib': { version: dependency },
        },
      });
    try {
      git('init', '-q');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.com');
      mkdirSync(join(cwd, 'js', '.changeset'), { recursive: true });
      mkdirSync(join(cwd, 'rust', 'src'), { recursive: true });
      write('js/package.json', '{"version":"1.0.0"}');
      write('js/package-lock.json', npmLock('1.0.0', '1.2.3'));
      write('js/.changeset/patch.md', 'patch');
      write('rust/Cargo.toml', cargo('1.0.0'));
      write('rust/src/lib.rs', '');
      git('add', '.');
      git('commit', '-qm', 'tested');
      const tested = git('rev-parse', 'HEAD');
      const check = (language) =>
        spawnSync('bash', [script, language, 'HEAD'], {
          cwd,
          env: { ...process.env, RELEASE_TESTED_SHA: tested },
          encoding: 'utf8',
        });

      write('rust/src/lib.rs', 'pub fn changed() {}');
      git('commit', '-qam', 'untested Rust source');
      expect(check('js').status).toBe(0);
      expect(check('rust').stderr).toContain('Release inputs changed');
      git('reset', '--hard', tested);

      write('js/package.json', '{"version":"1.0.1"}');
      write('js/package-lock.json', npmLock('1.0.1', '1.2.3'));
      rmSync(join(cwd, 'js/.changeset/patch.md'));
      git('commit', '-qam', '1.0.1');
      expect(check('js').stderr).toContain('Release inputs changed');
      git('commit', '--amend', '--author', bot, '--no-edit', '-q');
      expect(check('js').status).toBe(0);

      write('js/package-lock.json', npmLock('1.0.1', '1.2.4'));
      git('commit', '-qam', '1.0.1', '--author', bot);
      expect(check('js').stderr).toContain('Release inputs changed');
      git('reset', '--hard', 'HEAD^');

      write('rust/Cargo.toml', cargo('1.0.1'));
      git(
        'commit',
        '-qam',
        'chore: release rust-v1.0.1 (Rust)',
        '--author',
        bot
      );
      expect(check('rust').status).toBe(0);
      expect(check('js').status).toBe(0);

      write(
        'rust/Cargo.toml',
        `${cargo('1.0.2')}[dependencies]\nlib = "2.0.0"\n`
      );
      git(
        'commit',
        '-qam',
        'chore: release rust-v1.0.2 (Rust)',
        '--author',
        bot
      );
      expect(check('rust').stderr).toContain('Release inputs changed');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
);

test('release commits preserve their message literally without shell parsing', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-commit-'));
  const original = process.cwd();
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  try {
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(cwd, 'package.json'), '{}');
    git('add', 'package.json');
    process.chdir(cwd);
    const message = '1.4.1 "quoted" \\ literal $(echo unintended)';
    await commitReleaseVersion(message);
    expect(git('log', '-1', '--format=%B').trim()).toBe(message);
  } finally {
    process.chdir(original);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('release staging refuses unrelated tracked and untracked files', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-metadata-'));
  const original = process.cwd();
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  try {
    git('init');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(cwd, 'package.json'), '{}');
    git('add', '.');
    git('commit', '-m', 'base');
    process.chdir(cwd);
    writeFileSync(join(cwd, 'package.json'), '{"version":"1.0.1"}');
    writeFileSync(join(cwd, 'unrelated.txt'), 'must never publish');
    expect(stageReleaseMetadata).toThrow('outside');
    expect(git('diff', '--cached', '--name-only').toString()).toBe('');
    rmSync(join(cwd, 'unrelated.txt'));
    stageReleaseMetadata();
    expect(git('diff', '--cached', '--name-only').toString().trim()).toBe(
      'package.json'
    );
    expect(readFileSync(join(cwd, 'package.json'), 'utf8')).toContain('1.0.1');
  } finally {
    process.chdir(original);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('release staging is safe to repeat after consuming a fragment', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-restaging-'));
  const original = process.cwd();
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  try {
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    mkdirSync(join(cwd, '.changeset'));
    writeFileSync(join(cwd, 'package.json'), '{}');
    writeFileSync(join(cwd, '.changeset/release.md'), 'patch');
    git('add', '.');
    git('commit', '-qm', 'base');
    rmSync(join(cwd, '.changeset/release.md'));
    process.chdir(cwd);
    stageReleaseMetadata();
    stageReleaseMetadata();
    expect(git('diff', '--cached', '--name-only').trim()).toBe(
      '.changeset/release.md'
    );
  } finally {
    process.chdir(original);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('a release retry resumes publication when main has consumed its changeset', () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-retry-'));
  const checkout = join(directory, 'checkout');
  const remote = join(directory, 'remote.git');
  const output = join(directory, 'github-output');
  const preload = join(directory, 'preload.mjs');
  const cwd = join(checkout, 'js');
  const git = (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    mkdirSync(join(cwd, '.changeset'), { recursive: true });
    mkdirSync(join(cwd, 'scripts'));
    git('init', '-q', '-b', 'main', checkout);
    git('init', '-q', '--bare', remote);
    git('config', 'core.autocrlf', 'false');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('remote', 'add', 'origin', remote);

    const fragment = join(cwd, '.changeset', 'pending.md');
    const manifest = join(cwd, 'package.json');
    writeFileSync(fragment, "---\n'command-stream': patch\n---\n\nDemo fix.\n");
    const writeVersion = (version) =>
      writeFileSync(
        manifest,
        JSON.stringify({
          version,
          scripts: { 'changeset:version': 'bun scripts/version.mjs' },
        })
      );
    writeVersion('3.0.0');
    writeFileSync(join(cwd, 'scripts', 'merge-changesets.mjs'), '');
    writeFileSync(
      join(cwd, 'scripts', 'version.mjs'),
      'throw new Error("No unreleased changesets found.");\n'
    );
    git('add', '.');
    git('commit', '-qm', 'pending release');
    const original = git('rev-parse', 'HEAD');

    rmSync(fragment);
    writeVersion('3.0.1');
    git('commit', '-qam', '3.0.1');
    const released = git('rev-parse', 'HEAD');
    git('push', '-q', 'origin', 'main');
    git('reset', '--hard', original);

    // Keep the release retry independent of the CDN while using the real shell.
    writeFileSync(
      preload,
      `import { mock } from 'bun:test';
import { $ } from ${JSON.stringify(import.meta.resolve('../src/$.mjs'))};
mock.module(${JSON.stringify(import.meta.resolve('../scripts/use-m-loader.mjs'))}, () => ({
  loadUseM: async () => async (name) =>
    name === 'command-stream' ? { $ } : { makeConfig: () => ({ mode: 'changeset' }) },
}));\n`
    );
    execFileSync(
      process.execPath,
      [
        '--preload',
        preload,
        join(import.meta.dir, '../scripts/version-and-commit.mjs'),
        '--mode',
        'changeset',
      ],
      { cwd, env: { ...process.env, GITHUB_OUTPUT: output }, timeout: 10_000 }
    );

    expect(git('rev-parse', 'HEAD')).toBe(released);
    expect(readFileSync(output, 'utf8').trim().split('\n')).toEqual([
      'version_committed=false',
      'already_released=true',
      'new_version=3.0.1',
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

test('only a lost push race is rebased and retried', async () => {
  let pushes = 0;
  let rebases = 0;
  await pushWithRetry({
    push: async () =>
      ++pushes === 1
        ? { code: 1, stderr: 'updates were rejected (fetch first)' }
        : { code: 0 },
    rebase: async () => {
      rebases++;
    },
  });
  expect(pushes).toBe(2);
  expect(rebases).toBe(1);
});

test.each([
  'GH013: repository rule violations [rejected] (fetch first)',
  'authentication failed',
  'network unavailable',
])('push failure stops immediately: %s', async (stderr) => {
  let attempts = 0;
  await expect(
    pushWithRetry({
      push: async () => {
        attempts++;
        return { code: 1, stderr };
      },
      rebase: async () => {
        throw new Error('must not rebase');
      },
    })
  ).rejects.toThrow('Git push failed');
  expect(attempts).toBe(1);
});
