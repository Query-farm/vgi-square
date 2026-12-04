#!/usr/bin/env bash
# Fail unless the release tag (e.g. v0.1.0) matches the version in package.json.
set -euo pipefail
tag="${1:?usage: check-version.sh <tag>}"
want="${tag#v}"
have="$(sed -n -E 's/^  "version": "([^"]+)".*/\1/p' package.json | head -1)"
[ "$want" = "$have" ] || { echo "tag $tag != package.json version $have" >&2; exit 1; }
metadata="$(sed -n -E 's/^export const VERSION = "([^"]+)";.*/\1/p' src/meta.ts)"
[ "$have" = "$metadata" ] || { echo "package.json version $have != catalog version $metadata" >&2; exit 1; }
echo "version OK: $have"
