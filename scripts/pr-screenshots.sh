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

if ! git clone -q --depth 1 --branch ui-screenshots "$remote" "$store" 2>/dev/null; then
  git init -q "$store"
  git -C "$store" checkout -q --orphan ui-screenshots
  git -C "$store" remote add origin "$remote"
fi

folder="pr-$pr/manual"
mkdir -p "$store/$folder"
cp "$@" "$store/$folder/"
git -C "$store" add -A
git -C "$store" commit -q -m "screenshots for #$pr"
for attempt in 1 2 3 4 5; do
  git -C "$store" push -q origin HEAD:ui-screenshots && break
  [ "$attempt" -eq 5 ] && { echo "push to ui-screenshots failed" >&2; exit 1; }
  git -C "$store" pull -q --rebase origin ui-screenshots
done

sha="$(git -C "$store" rev-parse HEAD)"
for image in "$@"; do
  name="$(basename "$image")"
  echo "![${name%.*}](https://raw.githubusercontent.com/$repo/$sha/$folder/$name)"
done
