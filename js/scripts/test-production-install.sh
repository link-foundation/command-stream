#!/usr/bin/env bash
# Run inside a clean Node slim container with a packed package at $1.
set -euo pipefail

archive="$(realpath "$1")"
mode="${2:-scripts-enabled}"
script_directory="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
for tool in make gcc g++ python3; do
  if command -v "$tool" >/dev/null 2>&1; then
    echo "Unexpected build tool in clean install environment: $tool" >&2
    exit 1
  fi
done

flags=(--omit=dev --no-audit --no-fund)
if [ "${CI_SCRIPTS_DEBUG:-false}" = true ]; then
  flags+=(--foreground-scripts)
fi
npm_version="$(npm --version)"
scopes=(local global)
case "$mode" in
  scripts-enabled) ;;
  scripts-disabled) flags+=(--ignore-scripts) ;;
  omit-optional)
    flags+=(--omit=optional)
    # npm/cli#8284: --global still installs optional dependencies from tarballs.
    # Exercise optional omission in a local prefix and global installs in both
    # script modes above.
    scopes=(local)
    ;;
  *) echo "Unknown install mode: $mode" >&2; exit 1 ;;
esac

directory="$(mktemp -d)"
trap 'rm -rf "$directory"' EXIT
for scope in "${scopes[@]}"; do
  consumer="$directory/$scope"
  mkdir -p "$consumer"
  cp "$script_directory/verify-production-install.mjs" "$consumer/check.mjs"
  cd "$consumer"
  # npm 12 requires explicit approval. Older npm versions already run scripts.
  # A project policy covers local installs; global installs use the CLI list.
  printf '%s\n' '{"private":true,"allowScripts":{"node-pty":true}}' > package.json
  if [ "$scope" = global ]; then
    global_flags=()
    if [ "${npm_version%%.*}" -ge 12 ]; then
      global_flags+=(--allow-scripts=node-pty)
    fi
    npm install --global --prefix "$consumer/prefix" "${flags[@]}" "${global_flags[@]}" "$archive"
    mkdir node_modules
    ln -s "$consumer/prefix/lib/node_modules/command-stream" node_modules/command-stream
    test -x "$consumer/prefix/bin/command-stream"
  else
    npm install "${flags[@]}" "$archive"
  fi
  if [ "$scope" = local ]; then
    # Audit the actual resolved consumer graph without repository exceptions.
    npm audit --omit=dev --audit-level=high
  fi
  node check.mjs "$scope" "$mode"
  # With the emulator explicitly installed, verify the existing native PTY
  # diagnostic in the same toolchain-free consumer.
  terminal_peer="$(node -p 'require("command-stream/package.json").peerDependencies["@xterm/headless"]')"
  if [ "$scope" = global ]; then
    npm install --global --prefix "$consumer/prefix" --ignore-scripts --no-audit --no-fund "@xterm/headless@$terminal_peer"
  else
    npm install "${flags[@]}" --ignore-scripts "@xterm/headless@$terminal_peer"
  fi
  node --input-type=module -e '
    import assert from "node:assert/strict";
    import { openTerminal } from "command-stream";
    await assert.rejects(openTerminal({ file: process.execPath, args: ["-e", ""] }),
      /command-stream: PTY support is unavailable/);
  '
  echo "PASS: Node $(node --version), $scope production install, $mode, no build toolchain"
done

# The consumer has no upstream ShellJS types. Compile both export conditions
# with only the normal Node types and the compiler, isolated from repo tooling.
typescript_version="$(node -p 'require(process.argv[1]).devDependencies.typescript' "$script_directory/../package.json")"
node_types_version="$(node -p 'require(process.argv[1]).devDependencies["@types/node"]' "$script_directory/../package.json")"
npm install --prefix "$directory/type-tools" --ignore-scripts --no-audit --no-fund \
  "typescript@$typescript_version" "@types/node@$node_types_version"
for scope in "${scopes[@]}"; do
  consumer="$directory/$scope"
  ln -s "$directory/type-tools/node_modules/@types" "$consumer/node_modules/@types"
  cp "$script_directory/production-types.mts" "$script_directory/production-types.cts" "$consumer/"
  node "$directory/type-tools/node_modules/typescript/bin/tsc" \
    --noEmit --strict --skipLibCheck false --target es2022 \
    --module nodenext --moduleResolution nodenext \
    "$consumer/production-types.mts" "$consumer/production-types.cts"
  echo "PASS: $scope isolated ESM/CommonJS production declarations"
done
