#!/usr/bin/env bash
# Keep the release on the source tested by its workflow. Another package's
# release, or this package's own generated version commit on a retry, is safe.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
language="$1"
candidate="$(git rev-parse --verify "$2^{commit}")"
tested="$(git rev-parse --verify "$RELEASE_TESTED_SHA^{commit}")"

case "$language" in
  js)
    scope=(js .github/scripts .github/workflows/js.yml fixtures/fy scripts eslint.config.js
      claude-profiles.mjs experiments extensions conformance .gitattributes README.md LICENSE)
    version_files=(js/package.json js/package-lock.json)
    metadata=("${version_files[@]}" js/CHANGELOG.md ':(glob)js/.changeset/*.md')
    ;;
  rust)
    scope=(rust .github/scripts/check-release-revision.sh .github/scripts/publish-preflight.mjs
      .github/scripts/simulate-fresh-merge.sh .github/workflows/rust.yml fixtures/fy .gitattributes README.md LICENSE)
    version_files=(rust/Cargo.toml rust/Cargo.lock rust/benchmarks/Cargo.lock)
    metadata=("${version_files[@]}" rust/CHANGELOG.md ':(glob)rust/changelog.d/*.md')
    ;;
  *)
    echo "Unknown release language: $language" >&2
    exit 2
    ;;
esac

fail_stale() {
  echo "::error::Release inputs changed after $tested was tested. Use the workflow run for the current main revision." >&2
  exit 1
}

version_only() {
  node --input-type=commonjs - "$1" "$language" "${version_files[@]}" <<'NODE'
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const [commit, language, ...files] = process.argv.slice(2);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const changed = git('diff', '--name-only', '-z', commit + '^', commit, '--', ...files);

function withoutVersion(content, path) {
  if (language === 'js') {
    const data = JSON.parse(content);
    delete data.version;
    if (path === 'js/package-lock.json') delete data.packages[''].version;
    return data;
  }
  // Cargo puts the workspace package's version directly after its name.
  return content.replace(
    /^(\[\[?package\]\]?\r?\nname = "command-stream"\r?\nversion = ")\d+\.\d+\.\d+(")$/m,
    '$1VERSION$2'
  );
}

for (const path of changed.split('\0').filter(Boolean)) {
  const before = withoutVersion(git('show', commit + '^:' + path), path);
  const after = withoutVersion(git('show', commit + ':' + path), path);
  if (!isDeepStrictEqual(before, after)) process.exit(1);
}
NODE
}

git merge-base --is-ancestor "$tested" "$candidate" || fail_stale

# A retry can find its version and changelog commit already on main. Allow only
# release automation commits that touched the same paths the writer can stage.
# Check the manifest and lockfile contents as well: author fields are forgeable.
exclude_metadata=()
for path in "${metadata[@]}"; do
  case "$path" in
    ':('*) exclude_metadata+=(":(exclude,glob)${path#*)}") ;;
    *) exclude_metadata+=(":(exclude)$path") ;;
  esac
done

git diff --quiet --no-renames "$tested" "$candidate" -- "${scope[@]}" "${exclude_metadata[@]}" || fail_stale
if git diff --quiet "$tested" "$candidate" -- "${metadata[@]}"; then
  exit 0
fi

commits="$(git log --full-history --format='%H' "$tested..$candidate" -- "${metadata[@]}")"
while IFS= read -r commit; do
  author="$(git show -s --format='%ae' "$commit")"
  [[ "$author" == '41898282+github-actions[bot]@users.noreply.github.com' ]] || fail_stale
  subject="$(git show -s --format='%s' "$commit")"
  case "$language" in
    js) [[ "$subject" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail_stale ;;
    rust) [[ "$subject" =~ ^chore:\ release\ rust-v[0-9]+\.[0-9]+\.[0-9]+\ \(Rust\)$ ]] || fail_stale ;;
  esac
  parents="$(git show -s --format='%P' "$commit")"
  [[ "$parents" != *' '* ]] || fail_stale
  git diff --quiet --no-renames "$commit^" "$commit" -- . "${exclude_metadata[@]}" || fail_stale
  version_only "$commit" || fail_stale
done <<< "$commits"
