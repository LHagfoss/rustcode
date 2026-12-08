#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "usage: scripts/pr-screenshots.sh <pr-number> <image>..." >&2
  exit 2
fi

pr="$1"
shift
for image in "$@"; do
  [ -f "$image" ] || { echo "not a file: $image" >&2; exit 2; }
done

repo="$(gh repo view --json nameWithOwner -q .nameWithOwner)"
remote="$(git remote get-url origin)"
store="$(mktemp -d "${TMPDIR:-/tmp}/pr-screenshots.XXXXXX")"
trap 'rm -rf "$store"' EXIT

ref="refs/screenshots/ui"
git init -q "$store"
git -C "$store" remote add origin "$remote"
if git -C "$store" fetch -q --depth 1 origin "$ref" 2>/dev/null; then
  git -C "$store" checkout -q --detach FETCH_HEAD
fi

folder="pr-$pr/manual"
mkdir -p "$store/$folder"
cp "$@" "$store/$folder/"
git -C "$store" add -A
git -C "$store" commit -q -m "screenshots for #$pr"
for attempt in 1 2 3 4 5; do
  git -C "$store" push -q origin "HEAD:$ref" && break
  [ "$attempt" -eq 5 ] && { echo "push to $ref failed" >&2; exit 1; }
  git -C "$store" fetch -q --depth 1 origin "$ref"
  git -C "$store" rebase -q FETCH_HEAD
done

sha="$(git -C "$store" rev-parse HEAD)"
for image in "$@"; do
  name="$(basename "$image")"
  echo "![${name%.*}](https://raw.githubusercontent.com/$repo/$sha/$folder/$name)"
done
