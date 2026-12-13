#!/usr/bin/env bash
# Reproduce npm/cli#8284 without published dependencies or lifecycle scripts.
set -euo pipefail

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/optional" "$work/parent" "$work/local"

printf '%s\n' '{"name":"ci-optional","version":"1.0.0"}' > "$work/optional/package.json"
(cd "$work/optional" && npm pack --ignore-scripts --silent --pack-destination "$work")
node -e '
  const directory = process.argv[1];
  console.log(JSON.stringify({
    name: "ci-parent",
    version: "1.0.0",
    optionalDependencies: { "ci-optional": "file:" + directory + "/ci-optional-1.0.0.tgz" },
  }));
' "$work" > "$work/parent/package.json"
(cd "$work/parent" && npm pack --ignore-scripts --silent --pack-destination "$work")

printf 'npm %s\n' "$(npm --version)"
flags=(--omit=optional --ignore-scripts --no-audit --no-fund)
npm install --prefix "$work/local" "${flags[@]}" "$work/ci-parent-1.0.0.tgz"
npm install --global --prefix "$work/global" "${flags[@]}" "$work/ci-parent-1.0.0.tgz"
actual_local="$(find "$work/local" -type d -name ci-optional -print)"
actual_global="$(find "$work/global" -type d -name ci-optional -print)"
test -z "$actual_local"
echo 'Local install omitted ci-optional'
if [ -n "$actual_global" ]; then
  echo 'Global install included ci-optional despite --omit=optional'
  exit 1
fi
echo 'Global install omitted ci-optional'
