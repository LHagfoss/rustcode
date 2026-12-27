#!/usr/bin/env python3
"""Prune superseded GitHub Actions caches on main and detect stale desktop caches.

GitHub enforces a 10 GB per-repository cache cap and evicts least-recently-used
entries once exceeded. When rustc stable updates or Cargo.lock changes, two
generations of Rust caches exceed 10 GB and evict desktop release or WebKit
caches. Keeping only the newest entry per logical cache prefix on main keeps
usage around ~5.5 GB with ample headroom.
"""

from __future__ import annotations

import argparse
import datetime
import json
import re
import subprocess
import sys

RUST_CACHE_RE = re.compile(r"^(v0-rust-.+)-([0-9a-f]{8})-([0-9a-f]{8})$")
BUN_INSTALL_RE = re.compile(r"^(bun-(?:Linux|macOS|Windows))-[0-9a-f]{64}$")
PLAYWRIGHT_WEBKIT_RE = re.compile(r"^(playwright-webkit-(?:Linux|macOS|Windows)-[^-]+)-.+$")
WEBKIT_DEBS_RE = re.compile(r"^(webkit-debs-[^-]+)-.+$")
SWIFT_REMOTE_RE = re.compile(r"^(swift-remote-(?:Linux|macOS)-[^-]+)-.+$")

DESKTOP_PAIRS = (
    ("v0-rust-desktop-macOS-Darwin-arm64", "v0-rust-aarch64-apple-darwin-Darwin-arm64"),
    ("v0-rust-desktop-Linux-Linux-x64", "v0-rust-x86_64-unknown-linux-gnu-Linux-x64"),
    ("v0-rust-desktop-Windows-Windows_NT-x64", "v0-rust-x86_64-pc-windows-msvc-Windows_NT-x64"),
)

DEFAULT_MIN_AGE_MINUTES = 10
DESKTOP_MAX_AGE_DAYS = 5


def parse_timestamp(raw: str) -> datetime.datetime:
    return datetime.datetime.fromisoformat(raw.replace("Z", "+00:00"))


def cache_group(key: str) -> str | None:
    for pattern in (
        RUST_CACHE_RE,
        BUN_INSTALL_RE,
        PLAYWRIGHT_WEBKIT_RE,
        WEBKIT_DEBS_RE,
        SWIFT_REMOTE_RE,
    ):
        match = pattern.match(key)
        if match:
            return match.group(1)
    return None


def rust_env_hash(key: str) -> str | None:
    match = RUST_CACHE_RE.match(key)
    return match.group(2) if match else None


def select_superseded(
    caches: list[dict],
    now: datetime.datetime,
    min_age_minutes: int = DEFAULT_MIN_AGE_MINUTES,
    ref: str = "refs/heads/main",
) -> list[dict]:
    groups: dict[str, list[dict]] = {}
    for cache in caches:
        if cache.get("ref") != ref:
            continue
        group = cache_group(cache.get("key", ""))
        if group is None:
            continue
        groups.setdefault(group, []).append(cache)

    min_age = datetime.timedelta(minutes=min_age_minutes)
    to_delete: list[dict] = []
    for entries in groups.values():
        if len(entries) <= 1:
            continue
        ordered = sorted(
            entries,
            key=lambda item: (parse_timestamp(item["created_at"]), item.get("id", 0)),
            reverse=True,
        )
        for stale in ordered[1:]:
            age = now - parse_timestamp(stale["created_at"])
            if age >= min_age:
                to_delete.append(stale)
    return to_delete


def desktop_stale_reasons(
    caches: list[dict],
    now: datetime.datetime,
    max_age_days: int = DESKTOP_MAX_AGE_DAYS,
    ref: str = "refs/heads/main",
) -> list[str]:
    latest_by_group: dict[str, dict] = {}
    for cache in caches:
        if cache.get("ref") != ref:
            continue
        group = cache_group(cache.get("key", ""))
        if group is None:
            continue
        prev = latest_by_group.get(group)
        if prev is None or parse_timestamp(cache["created_at"]) > parse_timestamp(prev["created_at"]):
            latest_by_group[group] = cache

    max_age = datetime.timedelta(days=max_age_days)
    reasons: list[str] = []
    for desktop_group, engine_group in DESKTOP_PAIRS:
        desktop = latest_by_group.get(desktop_group)
        if desktop is None:
            reasons.append(f"{desktop_group}: missing on {ref}")
            continue
        last_used = parse_timestamp(desktop.get("last_accessed_at") or desktop["created_at"])
        if now - last_used > max_age:
            reasons.append(f"{desktop_group}: last accessed >{max_age_days}d ago")
        engine = latest_by_group.get(engine_group)
        if engine is not None:
            desktop_env = rust_env_hash(desktop["key"])
            engine_env = rust_env_hash(engine["key"])
            if desktop_env and engine_env and desktop_env != engine_env:
                reasons.append(
                    f"{desktop_group}: rustc env {desktop_env} behind {engine_group} ({engine_env})"
                )
    return reasons


def fetch_caches(repo: str) -> list[dict]:
    out = subprocess.check_output(
        [
            "gh",
            "api",
            "--paginate",
            f"repos/{repo}/actions/caches?per_page=100",
            "--jq",
            ".actions_caches[]",
        ],
        text=True,
    )
    return [json.loads(line) for line in out.splitlines() if line.strip()]


def delete_cache(repo: str, cache_id: int) -> None:
    subprocess.run(
        ["gh", "api", "-X", "DELETE", f"repos/{repo}/actions/caches/{cache_id}"],
        check=True,
        stdout=subprocess.DEVNULL,
    )


def run_self_test() -> int:
    now = datetime.datetime(2026, 12, 27, 15, 0, tzinfo=datetime.timezone.utc)
    samples = [
        {
            "id": 1,
            "ref": "refs/heads/main",
            "key": "v0-rust-linux-Linux-x64-148a8ee9-a31ca1ff",
            "created_at": "2026-12-23T07:27:00Z",
            "last_accessed_at": "2026-12-23T07:27:00Z",
            "size_in_bytes": 500_000_000,
        },
        {
            "id": 2,
            "ref": "refs/heads/main",
            "key": "v0-rust-linux-Linux-x64-75b8ab0a-a31ca1ff",
            "created_at": "2026-12-26T11:59:00Z",
            "last_accessed_at": "2026-12-27T14:20:00Z",
            "size_in_bytes": 400_000_000,
        },
        {
            "id": 3,
            "ref": "refs/heads/main",
            "key": "v0-rust-linux-Linux-x64-aaaaaaaa-bbbbbbbb",
            "created_at": "2026-12-27T14:55:00Z",
            "last_accessed_at": "2026-12-27T14:55:00Z",
            "size_in_bytes": 400_000_000,
        },
        {
            "id": 4,
            "ref": "refs/pull/123/merge",
            "key": "v0-rust-linux-Linux-x64-148a8ee9-a31ca1ff",
            "created_at": "2026-12-20T00:00:00Z",
            "last_accessed_at": "2026-12-20T00:00:00Z",
            "size_in_bytes": 400_000_000,
        },
        {
            "id": 5,
            "ref": "refs/heads/main",
            "key": "bun-Linux-" + "a" * 64,
            "created_at": "2026-12-11T09:39:00Z",
            "last_accessed_at": "2026-12-11T09:39:00Z",
            "size_in_bytes": 180_000_000,
        },
        {
            "id": 6,
            "ref": "refs/heads/main",
            "key": "bun-Linux-" + "b" * 64,
            "created_at": "2026-12-26T11:31:00Z",
            "last_accessed_at": "2026-12-27T14:20:00Z",
            "size_in_bytes": 180_000_000,
        },
        {
            "id": 7,
            "ref": "refs/heads/main",
            "key": "bun-5yCU7osVKnB2twDWQtWzEtdhAQU=",
            "created_at": "2026-12-11T13:24:00Z",
            "last_accessed_at": "2026-12-27T14:20:00Z",
            "size_in_bytes": 36_000_000,
        },
        {
            "id": 8,
            "ref": "refs/heads/main",
            "key": "v0-rust-linux-lint-Linux-x64-75b8ab0a-a31ca1ff",
            "created_at": "2026-12-26T11:57:00Z",
            "last_accessed_at": "2026-12-27T14:20:00Z",
            "size_in_bytes": 270_000_000,
        },
    ]
    deleted_ids = sorted(item["id"] for item in select_superseded(samples, now))
    assert deleted_ids == [1, 2, 5], f"unexpected deleted ids: {deleted_ids}"

    # Verify recent entries (<10m) are never deleted even when another is newer.
    recent_pair = [
        {
            "id": 10,
            "ref": "refs/heads/main",
            "key": "v0-rust-linux-Linux-x64-11111111-a31ca1ff",
            "created_at": "2026-12-27T14:54:00Z",
        },
        {
            "id": 11,
            "ref": "refs/heads/main",
            "key": "v0-rust-linux-Linux-x64-22222222-a31ca1ff",
            "created_at": "2026-12-27T14:58:00Z",
        },
    ]
    assert select_superseded(recent_pair, now) == []

    # Verify desktop staleness catches missing, rustc mismatch, and >5d old caches.
    stale_set = [
        {
            "ref": "refs/heads/main",
            "key": "v0-rust-desktop-macOS-Darwin-arm64-5711143c-05d74c67",
            "created_at": "2026-12-26T10:00:00Z",
            "last_accessed_at": "2026-12-26T10:00:00Z",
        },
        {
            "ref": "refs/heads/main",
            "key": "v0-rust-aarch64-apple-darwin-Darwin-arm64-a72e6595-a31ca1ff",
            "created_at": "2026-12-26T12:00:00Z",
            "last_accessed_at": "2026-12-26T12:00:00Z",
        },
        {
            "ref": "refs/heads/main",
            "key": "v0-rust-desktop-Linux-Linux-x64-15d7adf4-05d74c67",
            "created_at": "2026-12-20T10:00:00Z",
            "last_accessed_at": "2026-12-20T10:00:00Z",
        },
        {
            "ref": "refs/heads/main",
            "key": "v0-rust-x86_64-unknown-linux-gnu-Linux-x64-15d7adf4-a31ca1ff",
            "created_at": "2026-12-26T12:00:00Z",
            "last_accessed_at": "2026-12-26T12:00:00Z",
        },
    ]
    reasons = desktop_stale_reasons(stale_set, now)
    assert len(reasons) == 3, f"expected 3 stale reasons, got {reasons}"
    assert "rustc env 5711143c behind" in reasons[0]
    assert "last accessed >5d ago" in reasons[1]
    assert "missing on refs/heads/main" in reasons[2]

    fresh_set = [
        {
            "ref": "refs/heads/main",
            "key": "v0-rust-desktop-macOS-Darwin-arm64-a72e6595-05d74c67",
            "created_at": "2026-12-26T13:00:00Z",
            "last_accessed_at": "2026-12-26T13:00:00Z",
        },
        {
            "ref": "refs/heads/main",
            "key": "v0-rust-aarch64-apple-darwin-Darwin-arm64-a72e6595-a31ca1ff",
            "created_at": "2026-12-26T12:00:00Z",
            "last_accessed_at": "2026-12-26T12:00:00Z",
        },
        {
            "ref": "refs/heads/main",
            "key": "v0-rust-desktop-Linux-Linux-x64-15d7adf4-05d74c67",
            "created_at": "2026-12-26T13:00:00Z",
            "last_accessed_at": "2026-12-26T13:00:00Z",
        },
        {
            "ref": "refs/heads/main",
            "key": "v0-rust-x86_64-unknown-linux-gnu-Linux-x64-15d7adf4-a31ca1ff",
            "created_at": "2026-12-26T12:00:00Z",
            "last_accessed_at": "2026-12-26T12:00:00Z",
        },
        {
            "ref": "refs/heads/main",
            "key": "v0-rust-desktop-Windows-Windows_NT-x64-c8515d86-05d74c67",
            "created_at": "2026-12-26T13:00:00Z",
            "last_accessed_at": "2026-12-26T13:00:00Z",
        },
        {
            "ref": "refs/heads/main",
            "key": "v0-rust-x86_64-pc-windows-msvc-Windows_NT-x64-c8515d86-a31ca1ff",
            "created_at": "2026-12-26T12:00:00Z",
            "last_accessed_at": "2026-12-26T12:00:00Z",
        },
    ]
    assert desktop_stale_reasons(fresh_set, now) == []
    print("ci-prune-caches self-test passed")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", help="owner/repo slug")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--check-desktop-stale", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()

    if args.self_test:
        return run_self_test()
    if not args.repo:
        parser.error("--repo is required unless --self-test is set")

    caches = fetch_caches(args.repo)
    now = datetime.datetime.now(datetime.timezone.utc)

    if args.check_desktop_stale:
        reasons = desktop_stale_reasons(caches, now)
        if reasons:
            for reason in reasons:
                print(f"desktop cache stale: {reason}")
            return 1
        print("all desktop release caches are fresh and match the current toolchain")
        return 0

    stale = select_superseded(caches, now)
    reclaimed = 0
    for item in stale:
        size_mb = item.get("size_in_bytes", 0) / (1024 * 1024)
        reclaimed += item.get("size_in_bytes", 0)
        if args.dry_run:
            print(f"[dry-run] would delete {item['id']} ({size_mb:.1f} MB): {item['key']}")
            continue
        try:
            delete_cache(args.repo, item["id"])
            print(f"deleted superseded cache {item['id']} ({size_mb:.1f} MB): {item['key']}")
        except subprocess.CalledProcessError as exc:
            print(f"warning: failed to delete cache {item['id']}: {exc}", file=sys.stderr)
    print(f"pruned {len(stale)} superseded caches ({reclaimed / (1024 * 1024):.1f} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
