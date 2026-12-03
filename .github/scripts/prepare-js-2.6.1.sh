#!/usr/bin/env bash
set -euo pipefail

repo=$(git rev-parse --show-toplevel)
destination=$1
# Source commit of js-v2.6.0. Use the commit so moving a tag cannot change the backport.
git -C "$repo" archive b6a94e3cb04d4352d69d3cf8624344393a6ec957 js |
  tar -x -C "$destination"
git -C "$destination" apply --unidiff-zero "$repo/.github/patches/command-stream-2.6.1.patch"
