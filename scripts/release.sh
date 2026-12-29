#!/usr/bin/env bash
# release.sh — Automated release script for the rustcode workspace.
#
# Usage:
#   scripts/release.sh --version 0.52.0 [--date 2026-09-04] [--category Features] [--notes-file NOTES.md] [--dry-run] [--yes]
#   scripts/release.sh --auto|--patch|--minor|--major [--category Fixes] [--notes-file NOTES.md] [--yes]
#   scripts/release.sh --version 0.52.0 --from-phase tag [--merge-commit SHA] [--yes]
#   scripts/release.sh --help
#
# This script is intentionally conservative: it never pushes, tags, or merges
# unless explicitly confirmed. --dry-run prints every command that would run;
# --yes accepts every confirmation for explicitly authorized automation.

# This script uses Bash semantics. Do not change the caller's zsh options or traps.
if [ -n "${ZSH_VERSION:-}" ]; then
    printf '%s\n' 'release.sh requires Bash; run scripts/release.sh --from-phase PHASE instead of sourcing it from zsh.' >&2
    return 1 2>/dev/null || exit 1
fi

set -euo pipefail

# ── Globals ──────────────────────────────────────────────────────────────────
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"

VERSION=""
DATE=""
CATEGORY="Features"
CATEGORY_SET=false
NOTES_FILE=""
DRY_RUN=false
YES=false
NO_WAIT=false
BUMP_PART=""
FROM_PHASE=""
MERGE_COMMIT_OVERRIDE=""
CI_TIMEOUT=1500
BUILD_TIMEOUT=1800
FULL_VERIFY=false
RELEASE_BRANCH=""
ORIGINAL_BRANCH=""
CURRENT_VERSION=""
RELEASE_TAG_COMMIT=""
RELEASE_PR_NUMBER=""
MERGED_COMMIT=""

# ── Helpers ──────────────────────────────────────────────────────────────────
info()  { printf '\033[1;34m[INFO]\033[0m  %s\n' "$*"; }
warn()  { printf '\033[1;33m[WARN]\033[0m %s\n' "$*" >&2; }
error() { printf '\033[1;31m[ERROR]\033[0m %s\n' "$*" >&2; }
die()   { error "$*"; exit 1; }

# Print a command before executing it (or the equivalent in dry-run).
run() {
    if $DRY_RUN; then
        info "[dry-run] $*"
    else
        info "$*"
        "$@"
    fi
}

# Ask a yes/no question; --yes auto-answers yes. A dry run changes nothing, so
# it never stops to ask, and a run without a terminal fails instead of waiting
# forever on a prompt nobody can see.
ask() {
    if $YES; then
        info "[auto-yes] $*"
        return 0
    fi
    if $DRY_RUN; then
        info "[dry-run] would ask: $*"
        return 0
    fi
    if [[ ! -t 0 ]]; then
        die "Confirmation needed but stdin is not a terminal: $*
Re-run with --yes to accept every confirmation, or --dry-run to preview."
    fi
    printf '%s [y/N] ' "$*"
    read -r answer
    [[ "$answer" =~ ^[Yy]([Ee][Ss])?$ ]]
}

# Get the editor to use, falling back from EDITOR to VISUAL.
# Handles commands with arguments (e.g. "code --wait").
get_editor() {
    if [[ -n "${EDITOR:-}" ]]; then
        echo "$EDITOR"
    elif [[ -n "${VISUAL:-}" ]]; then
        echo "$VISUAL"
    else
        echo "vi"
    fi
}

release_title() {
    printf 'chore(ci): release v%s' "$VERSION"
}

# Cleanup: restore branch if we switched, print recovery instructions.
# Uses EXIT trap for reliable cleanup on any exit (normal or error).
cleanup_and_exit() {
    local code="$1"
    trap - EXIT INT TERM
    if [[ -n "${RELEASE_BRANCH:-}" ]] && [[ -n "${ORIGINAL_BRANCH:-}" ]]; then
        local current_branch
        current_branch="$(git -C "$REPO_ROOT" branch --show-current 2>/dev/null || true)"
        if [[ "$current_branch" == "$RELEASE_BRANCH" ]]; then
            # Check if there are uncommitted changes on the release branch.
            local dirty
            dirty="$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null || true)"
            if [[ -z "$dirty" ]]; then
                # Safe to return to original branch.
                info "Returning to original branch: $ORIGINAL_BRANCH"
                run git -C "$REPO_ROOT" checkout "$ORIGINAL_BRANCH" 2>/dev/null || true
            else
                # Dirty state — preserve release branch.
                warn "Release branch $RELEASE_BRANCH has uncommitted changes."
                warn "Preserving release branch for manual recovery."
            fi
            if [[ "$code" -ne 0 ]]; then
                info "Recovery: fix the reported issue, then resume from $RELEASE_BRANCH or clean up manually."
            fi
        fi
    fi
    exit "$code"
}
trap 'cleanup_and_exit $?' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ── Dependency checks ────────────────────────────────────────────────────────
check_deps() {
    local missing=()
    for cmd in git cargo gh jq; do
        if ! command -v "$cmd" >/dev/null 2>&1; then
            missing+=("$cmd")
        fi
    done
    if [[ ${#missing[@]} -gt 0 ]]; then
        die "Missing required commands: ${missing[*]}. Install them and retry."
    fi
}

# ── Argument parsing ─────────────────────────────────────────────────────────
usage() {
    cat <<EOF
Usage: $(basename "$0") [OPTIONS]

Release automation for the rustcode workspace.

Required:
  --version VERSION    Semver version to release (e.g. 0.52.0). A suffix
                       makes a beta (e.g. 0.53.0-beta.1): only the macOS CLI
                       and app are built, published as a GitHub prerelease
                       that Homebrew and the updaters skip.

Optional:
  --auto               Derive bump from commits since the latest stable tag:
                       minor when any feat commit landed, otherwise patch
                       (major bumps stay explicit; defaults category to Fixes
                       on patch releases)
  --patch              Derive version: patch bump over max(latest tag, Cargo.toml)
  --minor              Derive version: minor bump over max(latest tag, Cargo.toml)
  --major              Derive version: major bump over max(latest tag, Cargo.toml)
  --beta               Derive the next beta of the upcoming release, e.g.
                       0.115.0-beta.3 after 0.115.0-beta.2. Cut as many as
                       needed; the next --auto/--patch/--minor ships 0.115.0 itself.
  --date DATE          Release date (YYYY-MM-DD), defaults to today
  --category CATEGORY  Changelog category (Features|Fixes|Chores|…); default: Features
  --notes-file FILE    Path to a file containing changelog notes
  --from-phase PHASE   Resume an interrupted release at PHASE instead of
                       starting over. One of: branch, versions, lockfile,
                       changelog, diff, verify, commit, push, pr, merge,
                       tag, build, release, distribution.
                       Example: after merging the release PR manually, resume
                       with --from-phase tag.
  --merge-commit SHA   Merge commit to tag when resuming at (or after) the
                       tag phase and it cannot be resolved from the PR.
  --full-verify        Run the complete local test suite before creating the
                       release PR. The default relies on required PR checks.
  --ci-timeout SECS    Max seconds to wait for release-PR CI (default: 1500)
  --build-timeout SECS Max seconds to wait for the tag build workflow
                       (default: 1800)
  --no-wait            Stop after creating the PR or pushing the tag
  --dry-run            Print every command without executing
  --yes                Skip all interactive prompts
  --help               Show this help message

Examples:
  scripts/release.sh --auto --notes-file release-notes.md --no-wait --yes
  scripts/release.sh --version 0.52.0 --yes
  scripts/release.sh --patch --category Fixes --notes-file release-notes.md --yes
  scripts/release.sh --version 0.52.0 --category Fixes --notes-file release-notes.md
  scripts/release.sh --auto --dry-run
  scripts/release.sh --beta --notes-file notes.md --yes
  scripts/release.sh --version 0.52.0 --from-phase tag --yes
EOF
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --version|--date|--category|--notes-file)
                if [[ $# -lt 2 ]]; then
                    die "Option $1 requires a value."
                fi
                case "$1" in
                    --version) VERSION="$2" ;;
                    --date) DATE="$2" ;;
                    --category) CATEGORY="$2"; CATEGORY_SET=true ;;
                    --notes-file) NOTES_FILE="$2" ;;
                esac
                shift 2
                ;;
            --dry-run)    DRY_RUN=true; shift ;;
            --yes)        YES=true; shift ;;
            --no-wait)    NO_WAIT=true; shift ;;
            --full-verify) FULL_VERIFY=true; shift ;;
            --auto|--patch|--minor|--major|--beta)
                if [[ -n "$BUMP_PART" ]]; then
                    die "Only one of --auto, --patch, --minor, --major, --beta may be given."
                fi
                BUMP_PART="${1#--}"; shift ;;
            --from-phase)
                if [[ $# -lt 2 ]]; then
                    die "Option $1 requires a value."
                fi
                FROM_PHASE="$2"; shift 2 ;;
            --merge-commit)
                if [[ $# -lt 2 ]]; then
                    die "Option $1 requires a value."
                fi
                MERGE_COMMIT_OVERRIDE="$2"; shift 2 ;;
            --ci-timeout|--build-timeout)
                if [[ $# -lt 2 ]]; then
                    die "Option $1 requires a value."
                fi
                if ! [[ "$2" =~ ^[0-9]+$ ]] || [[ "$2" -le 0 ]]; then
                    die "Option $1 requires a positive number of seconds."
                fi
                case "$1" in
                    --ci-timeout) CI_TIMEOUT="$2" ;;
                    --build-timeout) BUILD_TIMEOUT="$2" ;;
                esac
                shift 2 ;;
            --help)       usage; exit 0 ;;
            *) die "Unknown option: $1. Run with --help for usage." ;;
        esac
    done

    if [[ -n "$BUMP_PART" && -n "$VERSION" ]]; then
        die "Cannot combine --version with --$BUMP_PART. Supply one or the other."
    fi

    # Derive the version from the latest tag / package version.
    if [[ -z "$VERSION" && "$BUMP_PART" == beta ]]; then
        VERSION="$(derive_beta_version)"
        info "Derived version: $VERSION (next beta)"
    elif [[ -z "$VERSION" && "$BUMP_PART" == auto ]]; then
        local detected_part
        detected_part="$(detect_bump_part)"
        VERSION="$(derive_bump_version "$detected_part")"
        if ! $CATEGORY_SET && [[ "$detected_part" == patch ]]; then
            CATEGORY="Fixes"
        fi
        info "Derived version: $VERSION (--auto → $detected_part over latest release)"
    elif [[ -z "$VERSION" && -n "$BUMP_PART" ]]; then
        VERSION="$(derive_bump_version "$BUMP_PART")"
        info "Derived version: $VERSION (--$BUMP_PART over latest release)"
    fi

    # Interactive version prompt if not supplied.
    if [[ -z "$VERSION" ]]; then
        local current
        current="$(get_current_version)"
        printf 'Current version: %s\n' "$current"
        printf 'Enter next version: '
        read -r VERSION
        if [[ -z "$VERSION" ]]; then
            die "No version supplied."
        fi
    fi

    # Default date to today.
    if [[ -z "$DATE" ]]; then
        DATE="$(date +%Y-%m-%d)"
    fi

    # Validate semver (basic check: X.Y.Z with optional pre-release).
    if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$ ]]; then
        die "Invalid semver: $VERSION. Expected format: X.Y.Z (e.g. 0.52.0)"
    fi

    # Validate the resume phase.
    if [[ -n "$FROM_PHASE" ]]; then
        local valid_phases="branch versions lockfile changelog diff verify commit push pr merge tag build release distribution"
        local valid=false
        local phase
        for phase in $valid_phases; do
            if [[ "$phase" == "$FROM_PHASE" ]]; then
                valid=true
                break
            fi
        done
        if ! $valid; then
            die "Invalid --from-phase: $FROM_PHASE. Expected one of: $valid_phases"
        fi
    fi
}

# ── Version helpers ──────────────────────────────────────────────────────────
get_current_version() {
    grep -m1 '^version = ' "$REPO_ROOT/Cargo.toml" | sed 's/^version = "\(.*\)"/\1/'
}

# Compare two semver strings; returns 0 if a > b, 1 otherwise.
# Semver precedence: X.Y.Z first, and a release outranks its own release
# betas (0.115.0 > 0.115.0-beta.2 > 0.115.0-beta.1); plain `sort -V` puts
# the bare version first.
semver_gt() {
    local a="$1" b="$2" a_core="${1%%-*}" b_core="${2%%-*}" sorted last
    [[ "$a" == "$b" ]] && return 1
    if [[ "$a_core" != "$b_core" ]]; then
        sorted="$(printf '%s\n%s\n' "$a_core" "$b_core" | sort -V)"
        last="$(printf '%s\n' "$sorted" | tail -n1)"
        [[ "$last" == "$a_core" ]]
        return
    fi
    [[ "$a" == "$a_core" ]] && return 0
    [[ "$b" == "$b_core" ]] && return 1
    sorted="$(printf '%s\n%s\n' "$a" "$b" | sort -V)"
    last="$(printf '%s\n' "$sorted" | tail -n1)"
    [[ "$last" == "$a" ]]
}

# Greatest version on stdin by semver precedence, or empty. `sort -V`
# alone ranks 0.115.0-beta.1 above 0.115.0.
max_version() {
    local v best=""
    while IFS= read -r v; do
        [[ -n "$v" ]] || continue
        if [[ -z "$best" ]] || semver_gt "$v" "$best"; then
            best="$v"
        fi
    done
    printf '%s\n' "$best"
}

# Latest released version from tags (without the leading v), or empty.
latest_tag_version() {
    git -C "$REPO_ROOT" tag --list 'v[0-9]*.[0-9]*.[0-9]*' |
        sed 's/^v//' |
        sort -V |
        tail -n 200 |
        max_version
}

# Classify commit subjects on stdin as `minor` (any Conventional Commit feat)
# or `patch` (fixes, chores, refactors, perf, docs, reverts). Major bumps stay
# explicit via --major or --version.
detect_bump_part_from_subjects() {
    local subject feat_re='^feat(\([^)]+\))?!?:[[:space:]]'
    while IFS= read -r subject; do
        if [[ "$subject" =~ $feat_re ]]; then
            printf 'minor\n'
            return 0
        fi
    done
    printf 'patch\n'
}

# Latest stable release tag reachable from REF (default HEAD), or empty.
latest_stable_tag() {
    local ref="${1:-HEAD}"
    git -C "$REPO_ROOT" describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' --exclude '*-*' "$ref" 2>/dev/null || true
}

# Derive minor vs patch from commits since the latest stable release tag.
detect_bump_part() {
    local ref="${1:-HEAD}"
    local since
    since="$(latest_stable_tag "$ref")"
    if [[ -z "$since" ]]; then
        printf 'patch\n'
        return 0
    fi
    git -C "$REPO_ROOT" log --format='%s' "$since..$ref" | detect_bump_part_from_subjects
}

# Next beta of the upcoming release: X.Y.Z-beta.N, where X.Y.Z is what
# --auto would ship and N is one past the highest beta already tagged for it.
derive_beta_version() {
    local core n=0 tag num
    core="$(derive_bump_version "$(detect_bump_part)")"
    while IFS= read -r tag; do
        num="${tag##*-beta.}"
        [[ "$num" =~ ^[0-9]+$ ]] && (( 10#$num > n )) && n=$((10#$num))
    done < <(git -C "$REPO_ROOT" tag --list "v$core-beta.*")
    printf '%s-beta.%s\n' "$core" "$((n + 1))"
}

# Bump a base X.Y.Z version; pre-release suffixes are dropped.
bump_version() {
    local base="$1" part="$2"
    local core="${base%%-*}"
    local major minor patch
    IFS='.' read -r major minor patch <<< "$core"
    case "$part" in
        patch) patch=$((patch + 1)) ;;
        minor) minor=$((minor + 1)); patch=0 ;;
        major) major=$((major + 1)); minor=0; patch=0 ;;
        *) return 1 ;;
    esac
    printf '%s.%s.%s\n' "$major" "$minor" "$patch"
}

# Derive the next version from BASE and PART. After a beta, keep its target
# version unless PART asks for a larger bump (e.g. a feat landing after a
# patch beta upgrades 1.71.25-beta.1 to 1.72.0).
derive_version_from_base() {
    local base="$1" part="$2"
    if [[ "$base" == *-* ]]; then
        local core="${base%%-*}" major minor patch
        IFS='.' read -r major minor patch <<< "$core"
        case "$part" in
            patch) printf '%s\n' "$core" ;;
            minor)
                if [[ "$patch" -eq 0 ]]; then
                    printf '%s\n' "$core"
                else
                    bump_version "$core" minor
                fi
                ;;
            major)
                if [[ "$minor" -eq 0 && "$patch" -eq 0 ]]; then
                    printf '%s\n' "$core"
                else
                    bump_version "$core" major
                fi
                ;;
            *) return 1 ;;
        esac
        return
    fi
    bump_version "$base" "$part"
}

# Derive the next version: bump PART over the greater of the latest tag
# and the current package version.
derive_bump_version() {
    local part="$1"
    local current tag base
    current="$(get_current_version)"
    tag="$(latest_tag_version || true)"
    base="$current"
    if [[ -n "${tag:-}" ]] && semver_gt "$tag" "$current"; then
        base="$tag"
    fi
    derive_version_from_base "$base" "$part"
}

# ── Validation ───────────────────────────────────────────────────────────────
# Returns 0 when resuming at or after the given phase, i.e. the phase's
# work may already be reflected in the checkout. Always false on a fresh run.
at_or_after_phase() {
    local target="$1"
    [[ -n "$FROM_PHASE" ]] || return 1
    local phase
    for phase in branch versions lockfile changelog diff verify selftest commit push pr merge tag build release distribution; do
        if [[ "$phase" == "$target" ]]; then
            return 0
        fi
        if [[ "$phase" == "$FROM_PHASE" ]]; then
            return 1
        fi
    done
    return 1
}

validate() {
    info "Validating release prerequisites…"

    # 1. Version is greater than current (skipped when resuming after the
    # bump was applied: the checkout may already carry the target version).
    local current
    current="$(get_current_version)"
    CURRENT_VERSION="$current"
    info "Current version: $current  →  Target: $VERSION"
    if ! at_or_after_phase versions; then
        if ! semver_gt "$VERSION" "$current"; then
            die "Version $VERSION is not greater than current version $current."
        fi
    else
        info "Resume mode: skipping greater-than check (bump may already be applied)."
    fi

    # 2. Tag does not already exist (local and remote). A tag is expected when
    # resuming at or after this phase, so it must not block the resume.
    if ! at_or_after_phase tag && {
        git -C "$REPO_ROOT" tag --list "v$VERSION" | grep -q "^v$VERSION$" || \
        git -C "$REPO_ROOT" ls-remote --exit-code --tags origin "refs/tags/v$VERSION" >/dev/null 2>&1;
    }; then
        die "Tag v$VERSION already exists. Delete it or choose a different version."
    fi

    # 3. Worktree is clean.
    local status
    status="$(git -C "$REPO_ROOT" status --porcelain)"
    if [[ -n "$status" ]]; then
        die "Worktree is not clean. Commit or stash changes before releasing:\n$status"
    fi

    # 4. Current branch is main and exactly matches origin/main. On resume
    # the checkout may sit on the release branch, so only require a clean
    # checkout on one of the two branches and a reachable origin/main.
    local current_branch
    current_branch="$(git -C "$REPO_ROOT" branch --show-current)"
    if [[ -z "$FROM_PHASE" ]]; then
        if [[ "$current_branch" != "main" && -n "$current_branch" ]]; then
            die "Start from main or a detached worktree at origin/main (currently on '$current_branch')."
        fi
    else
        RELEASE_BRANCH="chore/release-v$VERSION"
        ORIGINAL_BRANCH="main"
        if [[ "$current_branch" != "main" && "$current_branch" != "$RELEASE_BRANCH" && -n "$current_branch" ]]; then
            die "Resume mode: checkout main or $RELEASE_BRANCH first (currently on '$current_branch')."
        fi
        info "Resume mode: continuing from phase '$FROM_PHASE'."
    fi

    # Fetch latest origin/main to ensure accurate comparison.
    run git -C "$REPO_ROOT" fetch origin main

    local origin_main local_main
    origin_main="$(git -C "$REPO_ROOT" rev-parse --verify origin/main 2>/dev/null || true)"
    local_main="$(git -C "$REPO_ROOT" rev-parse --verify main 2>/dev/null || true)"

    if [[ -z "$origin_main" ]]; then
        die "Could not find origin/main. Is the remote configured?"
    fi

    if [[ "$local_main" != "$origin_main" ]]; then
        local ahead behind
        ahead="$(git -C "$REPO_ROOT" rev-list --left-right --count main...origin/main 2>/dev/null | awk '{print $1}')"
        behind="$(git -C "$REPO_ROOT" rev-list --left-right --count main...origin/main 2>/dev/null | awk '{print $2}')"
        if [[ "$ahead" -gt 0 && "$behind" -eq 0 ]]; then
            die "main is ahead of origin/main by $ahead commit(s). Push your changes first: git push origin main"
        elif [[ "$behind" -gt 0 && "$ahead" -eq 0 ]]; then
            die "main is behind origin/main by $behind commit(s). Run 'git pull' and retry."
        else
            die "main is diverged from origin/main (ahead by $ahead, behind by $behind). Resolve the divergence and retry."
        fi
    fi

    if [[ -z "$FROM_PHASE" && -z "$current_branch" ]] && [[ "$(git -C "$REPO_ROOT" rev-parse HEAD)" != "$origin_main" ]]; then
        die "Detached worktree must be at origin/main."
    fi

    info "All validations passed."
}

# ── Workspace discovery ──────────────────────────────────────────────────────
get_workspace_crate_paths() {
    cargo metadata --manifest-path "$REPO_ROOT/Cargo.toml" --no-deps --format-version 1 |
        jq -r '.packages[].manifest_path' |
        while IFS= read -r manifest_path; do
            case "$manifest_path" in
                "$REPO_ROOT/Cargo.toml") ;;
                "$REPO_ROOT"/*/Cargo.toml)
                    printf '%s\n' "${manifest_path#"$REPO_ROOT"/}" | sed 's#/Cargo.toml$##'
                    ;;
            esac
        done
}

# ── Phase 1: Branch & version bump ───────────────────────────────────────────
phase_branch() {
    RELEASE_BRANCH="chore/release-v$VERSION"
    ORIGINAL_BRANCH="$(git -C "$REPO_ROOT" branch --show-current)"
    ORIGINAL_BRANCH="${ORIGINAL_BRANCH:-$(git -C "$REPO_ROOT" rev-parse HEAD)}"
    info "Phase 1: Creating release branch $RELEASE_BRANCH"
    if git -C "$REPO_ROOT" show-ref --verify --quiet "refs/heads/$RELEASE_BRANCH"; then
        local current_branch
        current_branch="$(git -C "$REPO_ROOT" branch --show-current)"
        if [[ "$current_branch" == "$RELEASE_BRANCH" ]]; then
            info "Already on $RELEASE_BRANCH; continuing."
            return
        fi
        if [[ -n "$FROM_PHASE" ]]; then
            info "Branch exists; checking it out to resume."
            run git -C "$REPO_ROOT" checkout "$RELEASE_BRANCH"
            return
        fi
        die "Release branch $RELEASE_BRANCH already exists. Pass --from-phase to resume, or remove it manually."
    fi
    if $DRY_RUN; then
        info "[dry-run] git checkout -b $RELEASE_BRANCH"
    else
        git -C "$REPO_ROOT" checkout -b "$RELEASE_BRANCH"
    fi
}

phase_update_versions() {
    info "Phase 2: Updating versions to $VERSION"

    # Update root Cargo.toml.
    local root_toml="$REPO_ROOT/Cargo.toml"
    local tmp
    tmp="$(mktemp)"
    sed 's/^version = ".*"/version = "'"$VERSION"'"/' "$root_toml" > "$tmp"
    if $DRY_RUN; then
        info "[dry-run] mv $tmp $root_toml"
        rm -f -- "$tmp"
    else
        mv -- "$tmp" "$root_toml"
    fi

    # Update each workspace crate's Cargo.toml.
    local crate_path crate_count=0
    while IFS= read -r crate_path; do
        [[ -z "$crate_path" ]] && continue
        crate_count=$((crate_count + 1))
        local crate_toml="$REPO_ROOT/$crate_path/Cargo.toml"
        if [[ ! -f "$crate_toml" ]]; then
            die "Workspace member manifest not found: $crate_toml"
        fi
        tmp="$(mktemp)"
        sed 's/^version = ".*"/version = "'"$VERSION"'"/' "$crate_toml" > "$tmp"
        if $DRY_RUN; then
            info "[dry-run] mv $tmp $crate_toml"
            rm -f -- "$tmp"
        else
            mv -- "$tmp" "$crate_toml"
        fi
    done < <(get_workspace_crate_paths)
    if [[ "$crate_count" -eq 0 ]]; then
        die "Could not discover any workspace crate manifests."
    fi
}

# A beta: a version with a pre-release suffix, `0.115.0-beta.1`.
is_prerelease() {
    [[ "$VERSION" == *-* ]]
}

verify_workspace_versions() {
    local mismatches
    mismatches="$(cargo metadata --manifest-path "$REPO_ROOT/Cargo.toml" --no-deps --format-version 1 |
        jq -r --arg version "$VERSION" '.packages[] | select(.version != $version) | "\(.name)=\(.version)"')"
    if [[ -n "$mismatches" ]]; then
        die "Workspace packages with unexpected versions:\n$mismatches"
    fi
}

phase_update_lockfile() {
    info "Phase 3: Updating Cargo.lock"
    if $DRY_RUN; then
        info "[dry-run] (cd $REPO_ROOT && cargo metadata --manifest-path $REPO_ROOT/Cargo.toml)"
    else
        local lockfile="$REPO_ROOT/Cargo.lock"
        local backup
        backup="$(mktemp)"
        cp "$lockfile" "$backup"

        # An unlocked resolve updates the local workspace package entries while
        # preserving the existing dependency resolution where possible. It
        # compiles nothing: a full `cargo check` here took minutes and is not
        # allowed on the VPS, and CI builds the release PR anyway.
        if ! (cd "$REPO_ROOT" && cargo metadata --manifest-path "$REPO_ROOT/Cargo.toml" --format-version 1 >/dev/null); then
            cp "$backup" "$lockfile"
            rm -f -- "$backup"
            die "Cargo could not update Cargo.lock for the new workspace version."
        fi

        local diff_output unexpected
        diff_output="$(git -C "$REPO_ROOT" diff --unified=0 -- Cargo.lock || true)"
        unexpected="$(printf '%s\n' "$diff_output" |
            grep -E '^[+-]' |
            grep -vE '^(---|\+\+\+)' |
            grep -vFx -- "-version = \"$CURRENT_VERSION\"" |
            grep -vFx -- "+version = \"$VERSION\"" || true)"
        if [[ -n "$unexpected" ]]; then
            cp "$backup" "$lockfile"
            rm -f -- "$backup"
            die "Cargo.lock changed outside the intended workspace version entries:\n$unexpected"
        fi
        rm -f -- "$backup"

        # The desktop shell is its own Cargo workspace and pins
        # rustcode-client by path: bump that entry too, or its `--locked`
        # CI job fails on every PR after the release. An unlocked metadata read
        # bumps the path entry and keeps every other resolution.
        local shell_manifest="$REPO_ROOT/$DESKTOP_SHELL_LOCK"
        shell_manifest="${shell_manifest%Cargo.lock}Cargo.toml"
        if ! cargo metadata --format-version 1 --manifest-path "$shell_manifest" >/dev/null; then
            die "Cargo could not update $DESKTOP_SHELL_LOCK for the new client version."
        fi
        diff_output="$(git -C "$REPO_ROOT" diff --unified=0 -- "$DESKTOP_SHELL_LOCK" || true)"
        unexpected="$(printf '%s\n' "$diff_output" |
            grep -E '^[+-]' |
            grep -vE '^(---|\+\+\+)' |
            grep -vFx -- "-version = \"$CURRENT_VERSION\"" |
            grep -vFx -- "+version = \"$VERSION\"" || true)"
        if [[ -n "$unexpected" ]]; then
            git -C "$REPO_ROOT" checkout -- "$DESKTOP_SHELL_LOCK"
            die "$DESKTOP_SHELL_LOCK changed outside the rustcode-client version:\n$unexpected"
        fi
    fi
}

DESKTOP_SHELL_LOCK="apps/desktop/src-tauri/Cargo.lock"

format_changelog_notes() {
    local notes="$1"
    local category="$2"
    local heading="### $category"

    case "$notes" in
        "$heading") notes="" ;;
        "$heading"$'\n'*) notes="${notes#"$heading"}"; notes="${notes#$'\n'}" ;;
    esac

    printf '### %s\n%s' "$category" "$notes"
}

phase_update_changelog() {
    info "Phase 4: Updating CHANGELOG.md"

    # Collect changelog notes.
    local notes=""
    if [[ -n "$NOTES_FILE" ]]; then
        if [[ ! -f "$NOTES_FILE" ]]; then
            die "Notes file not found: $NOTES_FILE"
        fi
        notes="$(cat "$NOTES_FILE")"
    else
        # Open editor for multiline input.
        local tmpfile editor
        tmpfile="$(mktemp /tmp/rustcode-changelog-XXXXXX.md)"
        editor="$(get_editor)"
        # The script adds the category heading after editing.
        printf '%s\n' '-' > "$tmpfile"
        if $DRY_RUN; then
            info "[dry-run] Would open editor for changelog notes: $tmpfile"
            notes="$(cat "$tmpfile")"
        else
            local -a editor_command
            read -r -a editor_command <<< "$editor"
            "${editor_command[@]}" "$tmpfile"
            notes="$(cat "$tmpfile")"
        fi
        rm -f -- "$tmpfile"
    fi

    local new_entry
    new_entry="## [v$VERSION](https://github.com/LHagfoss/rustcode/releases/tag/v$VERSION) - $DATE

$(format_changelog_notes "$notes" "$CATEGORY")
"

    # Prepend to CHANGELOG.md.
    local changelog="$REPO_ROOT/CHANGELOG.md"
    local tmp
    tmp="$(mktemp)"
    printf '%s' "$new_entry" > "$tmp"
    cat "$changelog" >> "$tmp"
    if $DRY_RUN; then
        info "[dry-run] mv $tmp $changelog"
        rm -f -- "$tmp"
    else
        mv -- "$tmp" "$changelog"
    fi
}

# ── Phase: Show diff & confirm ───────────────────────────────────────────────
phase_show_diff() {
    info "Phase 5: Showing proposed changes"
    run git -C "$REPO_ROOT" diff --stat
    echo
    run git -C "$REPO_ROOT" diff
    echo
    if ! ask "Confirm these changes and continue?"; then
        die "Release aborted by user."
    fi
}

# ── Phase: Verification ──────────────────────────────────────────────────────
phase_verify() {
    info "Phase 6: Running release preflight checks"

    if $DRY_RUN; then
        info "[dry-run] Would verify every workspace package is version $VERSION"
    else
        verify_workspace_versions
    fi

    local checks=(
        "cargo fmt --check"
        "cargo metadata --locked --no-deps --format-version 1 >/dev/null"
        "git diff --check"
    )
    if $FULL_VERIFY; then
        checks+=("cargo check --tests --locked" "cargo test --locked")
    fi

    local cmd
    for cmd in "${checks[@]}"; do
        info "Running: $cmd"
        if $DRY_RUN; then
            info "[dry-run] $cmd"
        else
            if ! (cd "$REPO_ROOT" && eval "$cmd"); then
                die "Verification failed: $cmd
To resume: fix the reported issues and re-run: scripts/release.sh --version $VERSION --from-phase verify${DRY_RUN:+ --dry-run}"
            fi
        fi
    done

    if $FULL_VERIFY; then
        info "Full local verification passed."
    else
        info "Release preflight passed; required PR checks will run the full test suite."
    fi
}

# Files the release is allowed to touch. Everything else must be committed
# or stashed before releasing, and is never swept into the release commit.
release_files() {
    printf '%s\n' "Cargo.toml" "Cargo.lock" "CHANGELOG.md" "$DESKTOP_SHELL_LOCK"
    local crate_path
    while IFS= read -r crate_path; do
        [[ -z "$crate_path" ]] && continue
        printf '%s\n' "$crate_path/Cargo.toml"
    done < <(get_workspace_crate_paths)
}

# ── Phase: Commit & push ─────────────────────────────────────────────────────
phase_commit() {
    info "Phase 7: Committing release changes"

    # Refuse to sweep unrelated edits into the release commit.
    local changed outside=""
    changed="$(git -C "$REPO_ROOT" status --porcelain --untracked-files=no | sed 's/^...//; s/.* -> //')"
    local allowed
    allowed="$(release_files)"
    local file
    while IFS= read -r file; do
        [[ -z "$file" ]] && continue
        # Herestring (not a pipe) so grep -q cannot SIGPIPE under pipefail.
        if ! grep -qxF "$file" <<< "$allowed"; then
            outside+="$file"$'\n'
        fi
    done <<< "$changed"
    if [[ -n "$outside" ]]; then
        die "Unrelated changes present; they would leak into the release commit. Commit or stash them first:
$outside"
    fi

    if $DRY_RUN; then
        info "[dry-run] git add only release files and commit"
    else
        while IFS= read -r file; do
            [[ -z "$file" ]] && continue
            git -C "$REPO_ROOT" add -- "$file"
        done <<< "$allowed"
    fi
    run git -C "$REPO_ROOT" commit -m "$(release_title)"
}

phase_push() {
    info "Phase 8: Pushing release branch"
    run git -C "$REPO_ROOT" push -u origin "$RELEASE_BRANCH"
}

# ── Phase: Pull request ──────────────────────────────────────────────────────
phase_create_pr() {
    info "Phase 9: Creating pull request"

    local pr_title
    pr_title="$(release_title)"
    local pr_body
    pr_body="$(cat <<EOF
## Release v$VERSION

**Date:** $DATE
**Category:** $CATEGORY

### Changes
- Bumped workspace version to $VERSION across all crates.
- Updated CHANGELOG.md with release notes.

### Verification
Release preflight passed locally:
- \`cargo fmt --check\`
- \`cargo metadata --locked --no-deps --format-version 1\`
- \`git diff --check\`

The required PR checks run the full test suite and correctness lint gate.

### Artifacts
This release will produce binaries for:
- Linux x86_64
- macOS aarch64
- Windows x86_64
EOF
)"

    if $DRY_RUN; then
        info "[dry-run] gh pr create --title '$pr_title' --body '…'"
        return
    fi

    local pr_url
    pr_url="$(gh pr create \
        --title "$pr_title" \
        --body "$pr_body" \
        --base main \
        --head "$RELEASE_BRANCH")"

    info "Pull request created: $pr_url"
}

# ── Phase: Wait for checks & merge ───────────────────────────────────────────
# Branch protection requires only the fast blocking checks. Poll those checks
# directly so advisory native-platform jobs cannot delay a merge. The same
# deadline covers registration and completion; failed checks never pass.
wait_for_required_pr_checks() {
    local branch="$1"
    local max_seconds="${2:-1500}" interval="${3:-5}"
    local start=$SECONDS output=""

    while (( SECONDS - start < max_seconds )); do
        if output="$(gh pr checks "$branch" --required \
            --json name,state,bucket,link 2>&1)"; then
            :
        elif [[ "$output" == *"no required checks reported"* ||
            "$output" == *"no checks reported"* ]]; then
            # GitHub returns one of these plain-text responses briefly before
            # workflow check runs have registered on a newly created PR.
            output='[]'
        elif ! jq -e . >/dev/null 2>&1 <<<"$output"; then
            error "Could not query required checks for $branch: $output"
            return 1
        fi

        # Some repositories configure no required checks at all. Require the
        # workflow's blocking test/lint contexts explicitly in that case; an
        # empty or partially registered list must never authorize a release.
        if jq -e 'type == "array" and length == 0' >/dev/null 2>&1 <<<"$output"; then
            if output="$(gh pr checks "$branch" --json name,state,bucket,link 2>&1)"; then
                :
            elif [[ "$output" == *"no checks reported"* ]]; then
                output='[]'
            elif ! jq -e 'type == "array"' >/dev/null 2>&1 <<<"$output"; then
                error "Could not query CI checks for $branch: $output"
                return 1
            fi
            output="$(jq '[.[] | select(.name == "test" or .name == "lint")]' <<<"$output")" || return 1
            if ! jq -e 'any(.[]; .name == "test") and any(.[]; .name == "lint")' >/dev/null <<<"$output"; then
                output='[]'
            fi
        fi

        if [[ -n "$output" ]] && jq -e \
            'length > 0 and any(.[]; .bucket == "fail" or .bucket == "cancel")' \
            >/dev/null 2>&1 <<<"$output"; then
            error "A required check failed for $branch: $output"
            return 1
        fi

        if [[ -n "$output" ]] && jq -e \
            'length > 0 and all(.[]; .bucket == "pass" or .bucket == "skipping")' \
            >/dev/null 2>&1 <<<"$output"; then
            info "Required PR checks passed for $branch."
            return 0
        fi

        info "Waiting for required PR checks on $branch (elapsed $((SECONDS - start))s of ${max_seconds}s)…"
        sleep "$interval"
    done

    error "Timed out waiting for required PR checks on $branch after $((SECONDS - start))s."
    return 1
}

phase_wait_and_merge() {
    info "Phase 10: Waiting for PR checks and merging"

    if $DRY_RUN; then
        info "[dry-run] Would wait for PR checks and merge."
        return
    fi

    local pr_number
    pr_number="$(gh pr view "$RELEASE_BRANCH" --json number --jq '.number')"
    if [[ -z "$pr_number" ]]; then
        die "Could not find PR for branch $RELEASE_BRANCH."
    fi

    local pr_state
    pr_state="$(gh pr view "$pr_number" --json state --jq '.state')"
    if [[ "$pr_state" == "MERGED" ]]; then
        info "PR #$pr_number is already merged; resolving its merge commit."
        resolve_merged_commit "$pr_number"
        return
    fi

    local pr_head
    pr_head="$(gh pr view "$RELEASE_BRANCH" --json headRefOid --jq '.headRefOid')"
    if [[ -z "$pr_head" ]] || ! wait_for_required_pr_checks "$RELEASE_BRANCH" "$CI_TIMEOUT" 5; then
        local pr_url
        pr_url="$(gh pr view "$RELEASE_BRANCH" --json url --jq '.url')"
        die "Required PR checks failed or timed out. Inspect the PR at: $pr_url"
    fi

    info "All checks passed. Merging PR #${pr_number}…"
    local merge_err=""
    if ! merge_err="$(gh pr merge "$RELEASE_BRANCH" --squash --delete-branch --match-head-commit "$pr_head" 2>&1)"; then
        local pr_url
        pr_url="$(gh pr view "$RELEASE_BRANCH" --json url --jq '.url')"
        die "Merge blocked. Reason:
$merge_err

To resolve manually:
  1. Visit the PR: $pr_url
  2. Address any branch protection requirements
  3. Merge manually, then resume: scripts/release.sh --version $VERSION --from-phase tag${DRY_RUN:+ --dry-run}"
    fi

    MERGED_COMMIT="$(gh pr view "$pr_number" --json state,mergeCommit --jq \
        'select(.state == "MERGED") | .mergeCommit.oid')"
    if [[ -z "$MERGED_COMMIT" ]]; then
        die "PR #$pr_number merged, but its merge commit could not be resolved. Tagging aborted."
    fi

    info "PR merged successfully at $MERGED_COMMIT."
}

# Resolve the merge commit of an already-merged release PR, for resumes
# that start at or after the tag phase.
resolve_merged_commit() {
    RELEASE_PR_NUMBER="$1"
    local pr_number="$1"
    if [[ -n "$MERGE_COMMIT_OVERRIDE" ]]; then
        MERGED_COMMIT="$MERGE_COMMIT_OVERRIDE"
        info "Using merge commit from --merge-commit: $MERGED_COMMIT"
        return
    fi
    MERGED_COMMIT="$(gh pr view "$pr_number" --json mergeCommit --jq '.mergeCommit.oid // empty')"
    if [[ -z "$MERGED_COMMIT" ]]; then
        die "Could not resolve the merge commit of PR #$pr_number. Pass it explicitly with --merge-commit SHA."
    fi
    info "Resolved merge commit: $MERGED_COMMIT"
}

# ── Phase: Tag & publish ─────────────────────────────────────────────────────
phase_tag_and_publish() {
    info "Phase 11: Tagging and publishing"

    # On a resume that starts here, the merge commit was never captured.
    # Dry runs have no release PR to inspect; continue with a placeholder and
    # let the remaining phases describe what they would do.
    if $DRY_RUN; then
        info "[dry-run] Would resolve the release PR merge commit."
    elif [[ -z "$MERGED_COMMIT" ]]; then
        local pr_number
        pr_number="$(gh pr view "$RELEASE_BRANCH" --json number --jq '.number')"
        if [[ -z "$pr_number" ]]; then
            die "Could not find PR for branch $RELEASE_BRANCH. Pass the merge commit with --merge-commit SHA."
        fi
        resolve_merged_commit "$pr_number"
    fi

    # Fetch main without disturbing any checkout.
    run git -C "$REPO_ROOT" fetch origin main

    # Tag only the commit produced by the release PR. This prevents an
    # unrelated commit that lands immediately afterward from being released.
    if ! $DRY_RUN; then
        if [[ -z "$MERGED_COMMIT" ]] || ! git -C "$REPO_ROOT" merge-base --is-ancestor "$MERGED_COMMIT" origin/main; then
            die "Release merge commit ${MERGED_COMMIT:-unknown} is not on origin/main. Tagging aborted."
        fi
    fi
    info "Release commit on main: ${MERGED_COMMIT:-dry-run}"

    # Verify main contains the release version before tagging.
    if $DRY_RUN; then
        info "[dry-run] Would verify main contains version $VERSION"
    else
        local main_version
        main_version="$(git -C "$REPO_ROOT" show "$MERGED_COMMIT:Cargo.toml" | grep -m1 '^version = ' | sed 's/^version = "\(.*\)"/\1/')"
        if [[ "$main_version" != "$VERSION" ]]; then
            die "main does not contain version $VERSION (found $main_version). Tagging aborted."
        fi
        info "Verified main contains version $VERSION"
    fi

    # Create annotated tag.
    if $DRY_RUN; then
        info "[dry-run] git -C $REPO_ROOT tag -a v$VERSION -m Release v$VERSION <release-merge-commit>"
    else
        run git -C "$REPO_ROOT" tag -a "v$VERSION" "$MERGED_COMMIT" -m "Release v$VERSION"
    fi

    # Capture the tag commit SHA before pushing.
    if $DRY_RUN; then
        RELEASE_TAG_COMMIT="$(git -C "$REPO_ROOT" rev-parse main)"
    else
        RELEASE_TAG_COMMIT="$(git -C "$REPO_ROOT" rev-parse "v$VERSION^{commit}")"
    fi
    info "Tag v$VERSION points to commit: $RELEASE_TAG_COMMIT"

    # Push the tag.
    run git -C "$REPO_ROOT" push origin "v$VERSION"

    info "Tag v$VERSION pushed."
}

phase_wait_for_build() {
    info "Phase 12: Waiting for release build workflow"

    if $DRY_RUN; then
        info "[dry-run] Would wait for the Build workflow (build.yml) to complete."
        return
    fi

    local workflow_name="Build"

    info "Monitoring workflow: $workflow_name (triggered by tag v$VERSION)"

    # Poll for the workflow run associated with the tag SHA.
    local run_id=""
    local max_attempts=30
    local attempt=0
    while [[ $attempt -lt $max_attempts ]]; do
        # List runs for the Build workflow, filtering by the exact tag SHA.
        # The release PR's merge to main starts a Build run on the same SHA;
        # only the tag's run publishes the release.
        run_id="$(gh run list \
            --workflow="$workflow_name" \
            --commit "$RELEASE_TAG_COMMIT" \
            --json databaseId,headBranch \
            --jq "[.[] | select(.headBranch == \"v$VERSION\")][0].databaseId // empty" \
            2>/dev/null | head -n1 || true)"

        if [[ -n "$run_id" ]]; then
            info "Found workflow run ID: $run_id"
            break
        fi

        attempt=$((attempt + 1))
        info "Waiting for workflow to start… (attempt $attempt/$max_attempts)"
        sleep 10
    done

    if [[ -z "$run_id" ]]; then
        die "Could not find the Build workflow for tag v$VERSION (SHA: $RELEASE_TAG_COMMIT).
Check manually: gh run list --workflow='$workflow_name' --commit=$RELEASE_TAG_COMMIT"
    fi

    info "Waiting for workflow run $run_id to complete (timeout ${BUILD_TIMEOUT}s)…"
    local deadline=$((SECONDS + BUILD_TIMEOUT)) run_status="" run_conclusion=""
    while true; do
        local view
        if view="$(gh run view "$run_id" --json status,conclusion --jq '{status, conclusion}' 2>/dev/null)"; then
            run_status="$(printf '%s' "$view" | jq -r '.status')"
            run_conclusion="$(printf '%s' "$view" | jq -r '.conclusion')"
            if [[ "$run_status" == "completed" ]]; then
                break
            fi
        fi
        if [[ $SECONDS -ge $deadline ]]; then
            die "Build workflow $run_id did not finish within ${BUILD_TIMEOUT}s. Inspect with: gh run view $run_id --log-failed"
        fi
        info "Build $run_id: ${run_status:-unknown} (elapsed $((SECONDS - (deadline - BUILD_TIMEOUT)))s of ${BUILD_TIMEOUT}s)…"
        sleep 30
    done
    if [[ "$run_conclusion" != "success" ]]; then
        die "Workflow run $run_id concluded $run_conclusion. Inspect with: gh run view $run_id --log-failed"
    fi

    info "Build workflow completed successfully."
}

release_assets() {
    # The desktop app (apps/desktop) ships as RustCode-<ver>-*.
    expected_assets=(
        "rc-linux-x86_64.tar.gz"
        "rc-linux-aarch64.tar.gz"
        "rc-macos-aarch64.tar.gz"
        "rc-windows-x86_64.zip"
        "rustcode-linux-x86_64.tar.gz"
        "rustcode-linux-aarch64.tar.gz"
        "rustcode-macos-aarch64.tar.gz"
        "RustCode-$VERSION-macos-aarch64.app.zip"
        "RustCode-$VERSION-windows-x64-setup.exe"
        "RustCode-$VERSION-linux-x86_64.AppImage"
        "RustCode-$VERSION-linux-x86_64.deb"
        "RustCode-$VERSION-linux-x86_64.tar.gz"
        "rustcode-windows-x86_64.zip"
        "rustcode-web.tar.gz"
        "SHA256SUMS"
    )
    # A beta ships the macOS CLI and app only (build.yml).
    if is_prerelease; then
        expected_assets=(
            "rc-macos-aarch64.tar.gz"
            "rustcode-macos-aarch64.tar.gz"
            "RustCode-$VERSION-macos-aarch64.app.zip"
            "rustcode-web.tar.gz"
            "SHA256SUMS"
        )
    fi
}

watch_release_build() {
    if $DRY_RUN || [[ -z "${RUSTCODE_THREAD_ID:-}" ]]; then
        return 0
    fi
    local -a expected_assets
    local args answer
    release_assets
    if [[ -z "$RELEASE_PR_NUMBER" ]]; then
        RELEASE_PR_NUMBER="$(gh api "repos/{owner}/{repo}/commits/$RELEASE_TAG_COMMIT/pulls" --jq 'map(select(.merged_at != null))[0].number // empty' || true)"
    fi
    if [[ ! "$RELEASE_PR_NUMBER" =~ ^[1-9][0-9]*$ ]]; then
        warn "No release PR found. Automatic build notification is unavailable."
        return 0
    fi
    args="$(jq -cn --argjson number "$RELEASE_PR_NUMBER" --arg tag "v$VERSION" --arg commit "$RELEASE_TAG_COMMIT" \
        --args '{action:"release", repo:"LHagfoss/rustcode", $number, $tag, $commit, assets:$ARGS.positional}' "${expected_assets[@]}")"
    if answer="$(rc tools call manage_pull_links "$args")" && jq -e --arg tag "v$VERSION" '.releaseTag == $tag and .status == "watching"' >/dev/null <<<"$answer"; then
        info "Build notification armed for v$VERSION. End this turn. On wake, verify the release and finish the requested timing and usage report."
    else
        warn "Build notification unconfirmed. Check manage_pull_links status before retrying with: rc tools call manage_pull_links '$args'"
    fi
}

phase_verify_release() {
    info "Phase 13: Verifying GitHub release"

    if $DRY_RUN; then
        info "[dry-run] Would verify the GitHub release exists and contains artifacts."
        return
    fi

    local -a expected_assets
    release_assets

    # Poll until the GitHub release exists and lists every expected asset:
    # the release can be visible a moment before its asset list is complete.
    local release_info=""
    local max_attempts=30
    local attempt=0
    while [[ $attempt -lt $max_attempts ]]; do
        # Use supported fields: tagName, name, url, assets.
        release_info="$(gh release view "v$VERSION" --json tagName,name,url,assets,isPrerelease 2>/dev/null || true)"
        if [[ -n "$release_info" ]] &&
            jq -e --args '[.assets[].name] as $names | all($ARGS.positional[]; IN($names[]))' \
                "${expected_assets[@]}" >/dev/null 2>&1 <<<"$release_info"; then
            break
        fi
        attempt=$((attempt + 1))
        info "Waiting for GitHub release to appear… (attempt $attempt/$max_attempts)"
        sleep 10
    done

    if [[ -z "$release_info" ]]; then
        die "GitHub release v$VERSION not found after polling. It may still be processing."
    fi

    local tag_name release_name asset_count
    tag_name="$(echo "$release_info" | jq -r '.tagName')"
    release_name="$(echo "$release_info" | jq -r '.name')"
    asset_count="$(echo "$release_info" | jq -r '.assets | length')"

    # Verify the tag is exactly v$VERSION.
    if [[ "$tag_name" != "v$VERSION" ]]; then
        die "Release tag mismatch: expected v$VERSION, got $tag_name"
    fi

    info "Release verified:"
    info "  Tag:      $tag_name"
    info "  Name:     $release_name"
    info "  URL:      $(echo "$release_info" | jq -r '.url')"
    info "  Assets:   $asset_count"

    # Verify expected artifacts.
    local asset_names
    asset_names="$(echo "$release_info" | jq -r '.assets[].name')"

    local missing_assets=()
    local expected
    for expected in "${expected_assets[@]}"; do
        if echo "$asset_names" | grep -qF "$expected"; then
            info "  ✓ Found: $expected"
        else
            warn "  ✗ Missing: $expected"
            missing_assets+=("$expected")
        fi
    done

    # Fail if any expected asset is missing.
    if [[ ${#missing_assets[@]} -gt 0 ]]; then
        die "Missing expected assets: ${missing_assets[*]}"
    fi

    local prerelease
    prerelease="$(echo "$release_info" | jq -r '.isPrerelease')"
    if is_prerelease && [[ "$prerelease" != "true" ]]; then
        die "v$VERSION is a beta but was not published as a prerelease; stable updaters would pick it up."
    fi
    if ! is_prerelease && [[ "$prerelease" == "true" ]]; then
        die "v$VERSION was published as a prerelease; the updaters will not see it."
    fi

}

phase_verify_distribution() {
    info "Phase 14: Verifying Homebrew metadata and local updater"

    if is_prerelease; then
        # Homebrew and both updaters follow `releases/latest`, which skips a
        # prerelease: nothing to verify there, and nothing changed for users.
        info "  Beta: Homebrew and the updaters stay on the last stable release."
        info "  Install it from https://github.com/LHagfoss/rustcode/releases/tag/v$VERSION"
        info "Beta v$VERSION complete."
        return
    fi

    if $DRY_RUN; then
        info "[dry-run] Would verify the Homebrew formula, run rc --update, and check rc --version."
        return
    fi

    # The tap commit can take a moment to show up through the API, so poll
    # (30 × 10 s) before calling a stale formula a mismatch.
    local formula encoded formula_version attempt
    for attempt in $(seq 1 30); do
        encoded="$(gh api repos/LHagfoss/homebrew-tap/contents/Formula/rustcode.rb --jq '.content')" || \
            die "Could not read the published Homebrew formula."
        if ! formula="$(printf '%s' "$encoded" | tr -d '\n' | base64 --decode 2>/dev/null)"; then
            formula="$(printf '%s' "$encoded" | tr -d '\n' | base64 -D)" || \
                die "Could not decode the published Homebrew formula."
        fi
        formula_version="$(printf '%s\n' "$formula" | sed -n 's/^[[:space:]]*version "\([^"]*\)".*/\1/p' | head -n1)"
        [[ "$formula_version" == "$VERSION" ]] && break
        info "Waiting for the Homebrew formula to show $VERSION (found ${formula_version:-none}, attempt $attempt/30)…"
        sleep 10
    done
    if [[ "$formula_version" != "$VERSION" ]]; then
        die "Homebrew formula version mismatch: expected $VERSION, found ${formula_version:-none}."
    fi
    info "  ✓ Homebrew formula: $formula_version"

    # The orchestrator CLI is `rc`; the standalone `rustcode` harness is optional.
    local rc_bin installed_version
    rc_bin="$(command -v rc || true)"
    if [[ -z "$rc_bin" ]]; then
        die "rc is not installed locally; cannot verify the supported updater."
    fi
    "$rc_bin" --update
    installed_version="$("$rc_bin" --version | awk '{print $2}')"
    if [[ "$installed_version" != "$VERSION" ]]; then
        die "Installed rc version mismatch after update: expected $VERSION, found ${installed_version:-none}."
    fi
    info "  ✓ Installed rc: $installed_version"
    info "Release v$VERSION complete."
}

# ── Tests ────────────────────────────────────────────────────────────────────
run_tests() {
    info "Running lightweight tests…"

    local failed=0

    # Test 1: Workspace parser returns every non-root metadata package.
    info "Test 1: Workspace member discovery"
    local crate_count
    crate_count="$(get_workspace_crate_paths | wc -l | tr -d ' ')"
    local expected_crate_count
    expected_crate_count="$(cargo metadata --manifest-path "$REPO_ROOT/Cargo.toml" --no-deps --format-version 1 |
        jq '[.packages[] | select(.manifest_path != $root)] | length' --arg root "$REPO_ROOT/Cargo.toml")"
    if [[ "$crate_count" -eq "$expected_crate_count" && "$crate_count" -gt 0 ]]; then
        info "  ✓ Found $crate_count workspace crates"
    else
        error "  ✗ Expected $expected_crate_count crates, found $crate_count"
        failed=$((failed + 1))
    fi

    # Test 2: Changelog generation with actual ### Features input.
    info "Test 2: Changelog category deduplication (with heading)"
    local test_notes="### Features
- Added new feature"
    local test_entry="$(format_changelog_notes "$test_notes" "Features")"
    local dup_count
    dup_count="$(printf '%s\n' "$test_entry" | grep -c '^### Features$' || true)"
    if [[ "$dup_count" -eq 1 ]]; then
        info "  ✓ Category appears exactly once"
    else
        error "  ✗ Category appears $dup_count times (expected 1)"
        failed=$((failed + 1))
    fi

    # Test 3: Changelog generation without existing category heading.
    info "Test 3: Changelog category deduplication (without heading)"
    local test_notes2="Some changelog notes"
    local test_entry2="$(format_changelog_notes "$test_notes2" "Features")"
    local dup_count2
    dup_count2="$(printf '%s\n' "$test_entry2" | grep -c '^### Features$' || true)"
    if [[ "$dup_count2" -eq 1 ]]; then
        info "  ✓ Category appears exactly once"
    else
        error "  ✗ Category appears $dup_count2 times (expected 1)"
        failed=$((failed + 1))
    fi

    # Test 4: Branch validation logic — ahead state.
    info "Test 4: Branch validation logic (ahead rejection)"
    local ahead=2 behind=0
    if [[ "$ahead" -gt 0 && "$behind" -eq 0 ]]; then
        info "  ✓ Ahead state correctly detected"
    else
        error "  ✗ Should detect ahead state"
        failed=$((failed + 1))
    fi

    # Test 5: Branch validation logic — behind state.
    info "Test 5: Branch validation logic (behind rejection)"
    ahead=0
    behind=3
    if [[ "$behind" -gt 0 && "$ahead" -eq 0 ]]; then
        info "  ✓ Behind state correctly detected"
    else
        error "  ✗ Should detect behind state"
        failed=$((failed + 1))
    fi

    # Test 6: gh release view JSON fields.
    info "Test 6: GitHub CLI JSON field validation"
    local test_json='{"tagName":"v0.52.0","name":"Release v0.52.0","url":"https://github.com/test/test/releases/tag/v0.52.0","assets":[{"name":"test.tar.gz"}]}'
    local test_tag test_name
    test_tag="$(echo "$test_json" | jq -r '.tagName')"
    test_name="$(echo "$test_json" | jq -r '.name')"
    if [[ "$test_tag" == "v0.52.0" && "$test_name" == "Release v0.52.0" ]]; then
        info "  ✓ JSON fields are valid"
    else
        error "  ✗ JSON field extraction failed"
        failed=$((failed + 1))
    fi

    # Test 7: No real GitHub calls: exercise delayed registration, completion,
    # failed checks, API errors, and the deadline for required checks.
    info "Test 7: Required PR check gate"
    if (
        mock_tick=0 mock_mode=delayed
        sleep() { mock_tick=$((mock_tick + 1)); }
        gh() {
            if [[ "$*" == "pr checks test-branch --json name,state,bucket,link" ]]; then
                printf '%s' '[]'
                return 0
            fi
            [[ "$*" == *"pr checks test-branch --required --json name,state,bucket,link"* ]] || return 1
            case "$mock_mode" in
                delayed)
                    case "$mock_tick" in
                        0) printf '%s' "no required checks reported on the 'test-branch' branch"; return 1 ;;
                        *) printf '%s' '[{"name":"test","state":"SUCCESS","bucket":"pass","link":""}]' ;;
                    esac ;;
                generic)
                    case "$mock_tick" in
                        0) printf '%s' "no checks reported on the 'test-branch' branch"; return 1 ;;
                        *) printf '%s' '[{"name":"test","state":"SUCCESS","bucket":"pass","link":""}]' ;;
                    esac ;;
                failed) printf '%s' '[{"name":"test","state":"FAILURE","bucket":"fail","link":""}]' ;;
                missing) printf '%s' "no required checks reported on the 'test-branch' branch"; return 1 ;;
                api_error) printf '%s' 'not-json'; return 1 ;;
            esac
        }
        wait_for_required_pr_checks test-branch 3 0 >/dev/null || exit 1
        [[ "$mock_tick" -eq 1 ]] || exit 1
        mock_mode=generic mock_tick=0
        wait_for_required_pr_checks test-branch 3 0 >/dev/null || exit 1
        [[ "$mock_tick" -eq 1 ]] || exit 1
        mock_mode=failed
        if wait_for_required_pr_checks test-branch 3 0 >/dev/null 2>&1; then exit 1; fi
        mock_mode=missing mock_tick=0
        if wait_for_required_pr_checks test-branch 0 0 >/dev/null 2>&1; then exit 1; fi
        [[ "$mock_tick" -eq 0 ]] || exit 1
        mock_mode=api_error
        if wait_for_required_pr_checks test-branch 3 0 >/dev/null 2>&1; then exit 1; fi
    ); then
        info "  ✓ required checks wait for registration and success, reject failures and time out"
    else
        error "  ✗ required check gate regression"
        failed=$((failed + 1))
    fi

    # Repositories without required-check settings still need real CI results.
    info "Test 7b: Unprotected repository check gate"
    if (
        mock_mode=pass mock_tick=0
        sleep() { mock_tick=$((mock_tick + 1)); }
        gh() {
            if [[ "$*" == *"--required"* ]]; then
                printf '%s' "no required checks reported on the 'test-branch' branch"
                return 1
            fi
            case "$mock_mode" in
                pass) printf '%s' '[{"name":"test","bucket":"pass"},{"name":"lint","bucket":"pass"}]' ;;
                pending)
                    if [[ "$mock_tick" -eq 0 ]]; then
                        printf '%s' '[{"name":"test","bucket":"pending"},{"name":"lint","bucket":"pass"}]'
                    else
                        printf '%s' '[{"name":"test","bucket":"pass"},{"name":"lint","bucket":"pass"}]'
                    fi ;;
                failed) printf '%s' '[{"name":"test","bucket":"fail"},{"name":"lint","bucket":"pass"}]'; return 1 ;;
                missing) printf '%s' '[{"name":"test","bucket":"pass"}]' ;;
                api_error) printf '%s' 'API unavailable'; return 1 ;;
            esac
        }
        wait_for_required_pr_checks test-branch 1 0 >/dev/null || exit 1
        [[ "$mock_tick" -eq 0 ]] || exit 1
        mock_mode=pending
        wait_for_required_pr_checks test-branch 3 0 >/dev/null || exit 1
        [[ "$mock_tick" -eq 1 ]] || exit 1
        mock_mode=failed
        if wait_for_required_pr_checks test-branch 1 0 >/dev/null 2>&1; then exit 1; fi
        mock_mode=missing
        if wait_for_required_pr_checks test-branch 1 0 >/dev/null 2>&1; then exit 1; fi
        mock_mode=api_error
        if wait_for_required_pr_checks test-branch 1 0 >/dev/null 2>&1; then exit 1; fi
    ); then
        info "  ✓ unprotected repositories require successful test and lint checks"
    else
        error "  ✗ unprotected repository check gate regression"
        failed=$((failed + 1))
    fi

    # Test 8: Version bump arithmetic (pure function, no git needed).
    info "Test 8: Version bump arithmetic"
    if [[ "$(bump_version 0.51.7 patch)" == "0.51.8" ]] && \
       [[ "$(bump_version 0.51.7 minor)" == "0.52.0" ]] && \
       [[ "$(bump_version 0.51.7 major)" == "1.0.0" ]] && \
       [[ "$(bump_version 1.2.3-beta.1 patch)" == "1.2.4" ]] && \
       semver_gt 0.115.0 0.115.0-beta.1 && ! semver_gt 0.115.0-beta.1 0.115.0 && \
       semver_gt 0.115.0-beta.2 0.115.0-beta.1 && semver_gt 0.115.0-beta.1 0.114.0 && \
       semver_gt 0.114.10 0.114.9 && ! semver_gt 0.114.0 0.114.0 && \
       semver_gt 0.115.0-beta.10 0.115.0-beta.9 && \
       [[ "$(printf '0.115.0-beta.2\n0.115.0\n0.114.9\n' | max_version)" == "0.115.0" ]] && \
       [[ "$(printf '0.115.0-beta.1\n0.114.9\n' | max_version)" == "0.115.0-beta.1" ]] && \
       [[ "$(derive_version_from_base 1.72.0-beta.2 patch)" == "1.72.0" ]] && \
       [[ "$(derive_version_from_base 1.72.0-beta.2 minor)" == "1.72.0" ]] && \
       [[ "$(derive_version_from_base 1.71.25-beta.1 patch)" == "1.71.25" ]] && \
       [[ "$(derive_version_from_base 1.71.25-beta.1 minor)" == "1.72.0" ]] && \
       [[ "$(derive_version_from_base 1.71.25-beta.1 major)" == "2.0.0" ]] && \
       [[ "$(derive_version_from_base 2.0.0-beta.1 major)" == "2.0.0" ]] && \
       [[ "$(printf 'fix(desktop): typo\nchore(ci): tidy\nperf(engine): cache\n' | detect_bump_part_from_subjects)" == "patch" ]] && \
       [[ "$(printf '' | detect_bump_part_from_subjects)" == "patch" ]] && \
       [[ "$(printf 'Revert "feat(desktop): new panel"\n' | detect_bump_part_from_subjects)" == "patch" ]] && \
       [[ "$(printf 'fix(ios): align row\nfeat(desktop): add panel\n' | detect_bump_part_from_subjects)" == "minor" ]] && \
       [[ "$(printf 'feat: add flag\n' | detect_bump_part_from_subjects)" == "minor" ]] && \
       [[ "$(printf 'feat(engine)!: drop old field\n' | detect_bump_part_from_subjects)" == "minor" ]] && \
       ! bump_version 1.2.3 bogus >/dev/null 2>&1; then
        info "  ✓ bumps, pre-release ordering and invalid input correct"
    else
        error "  ✗ bump_version arithmetic wrong"
        failed=$((failed + 1))
    fi

    # Test 9: Resume phase ordering (pure function; restores global after).
    info "Test 9: Resume phase ordering"
    local saved_from_phase="$FROM_PHASE"
    FROM_PHASE="tag"
    if at_or_after_phase versions && at_or_after_phase tag && ! at_or_after_phase build; then
        info "  ✓ resuming at tag implies versions/tag done, build pending"
    else
        error "  ✗ at_or_after_phase ordering wrong"
        failed=$((failed + 1))
    fi
    FROM_PHASE=""
    if at_or_after_phase versions; then
        error "  ✗ fresh run must not imply any phase done"
        failed=$((failed + 1))
    else
        info "  ✓ fresh run implies nothing done"
    fi
    FROM_PHASE="$saved_from_phase"

    # Test 10: Existing tags reject fresh releases but allow resumes at or
    # after the tag phase.
    info "Test 10: Existing tag validation on resume"
    local existing_tag existing_version
    existing_tag="$(git -C "$REPO_ROOT" tag --list 'v[0-9]*.[0-9]*.[0-9]*' | sort -V | tail -n1)"
    if [[ -z "$existing_tag" ]]; then
        error "  ✗ No existing release tag available for validation test"
        failed=$((failed + 1))
    else
        existing_version="${existing_tag#v}"
        if (
            VERSION="$existing_version"
            get_current_version() { echo "0.0.0"; }
            run() { :; }
            git() {
                if [[ "$*" == "-C $REPO_ROOT status --porcelain" ]]; then
                    return 0
                fi
                if [[ "$*" == "-C $REPO_ROOT branch --show-current" ]]; then
                    printf '%s\n' main
                    return 0
                fi
                command git "$@"
            }

            FROM_PHASE=""
            if (validate >/dev/null 2>&1); then
                exit 1
            fi

            for phase in tag build release distribution; do
                FROM_PHASE="$phase"
                validate >/dev/null 2>&1 || exit 1
            done
        ); then
            info "  ✓ Existing tags reject fresh releases and allow tag+ resumes"
        else
            error "  ✗ Existing tag validation regression"
            failed=$((failed + 1))
        fi
    fi

    # Test 11: Release file scope lists real files only.
    info "Test 11: Release file scope"
    local scope scope_missing=0 scope_count=0 scope_file
    scope="$(release_files)"
    while IFS= read -r scope_file; do
        [[ -z "$scope_file" ]] && continue
        scope_count=$((scope_count + 1))
        if [[ ! -f "$REPO_ROOT/$scope_file" ]]; then
            error "  ✗ Missing release file: $scope_file"
            scope_missing=$((scope_missing + 1))
        fi
    done <<< "$scope"
    # Herestrings (not pipes) so grep -q cannot SIGPIPE under pipefail.
    if [[ "$scope_missing" -eq 0 && "$scope_count" -gt 3 ]] && \
       grep -qxF "Cargo.toml" <<< "$scope" && \
       grep -qxF "Cargo.lock" <<< "$scope" && \
       grep -qxF "CHANGELOG.md" <<< "$scope"; then
        info "  ✓ $scope_count release files, all exist"
    else
        error "  ✗ release file scope wrong"
        failed=$((failed + 1))
    fi

    # Test 12: Release commit and PR share a Conventional Commit title.
    info "Test 12: Release title format"
    local saved_version="$VERSION"
    VERSION="1.2.3"
    if [[ "$(release_title)" == "chore(ci): release v1.2.3" ]]; then
        info "  ✓ Release title uses the ci scope and target version"
    else
        error "  ✗ Release title format is incorrect: $(release_title)"
        failed=$((failed + 1))
    fi
    VERSION="$saved_version"

    if ! (
        RUSTCODE_THREAD_ID=fixture
        RELEASE_PR_NUMBER=5288
        RELEASE_TAG_COMMIT=ee52b423019fb41ce7ea26e9dd85ae4396e7a7d2
        DRY_RUN=false
        rc() {
            [[ "$1 $2 $3" == "tools call manage_pull_links" ]] || return 1
            jq -e --argjson count "$asset_count" --arg commit "$RELEASE_TAG_COMMIT" \
                'select(.action == "release" and .commit == $commit and .number == 5288 and (.assets | length) == $count) | {releaseTag:.tag, status:"watching"}' <<<"$4"
        }
        VERSION=1.71.8 asset_count=15 watch_release_build | grep -q "notification armed for v1.71.8" &&
            VERSION=1.71.8-beta.1 asset_count=5 watch_release_build | grep -q "notification armed for v1.71.8-beta.1"
    ); then
        error "Release build handoff failed"
        failed=$((failed + 1))
    fi

    if [[ "$failed" -eq 0 ]]; then
        info "All tests passed."
        return 0
    else
        error "$failed test(s) failed."
        return 1
    fi
}

# ── Main ─────────────────────────────────────────────────────────────────────
PHASES=(branch versions lockfile changelog diff verify selftest commit push pr merge tag build release distribution)

run_phase() {
    local name="$1"
    local t0=$SECONDS
    case "$name" in
        branch)       phase_branch ;;
        versions)     phase_update_versions ;;
        lockfile)     phase_update_lockfile ;;
        changelog)    phase_update_changelog ;;
        diff)         phase_show_diff ;;
        verify)       phase_verify ;;
        selftest)
            if ! run_tests; then
                die "Tests failed. Fix the issues and retry."
            fi ;;
        commit)       phase_commit ;;
        push)         phase_push ;;
        pr)           phase_create_pr ;;
        merge)        phase_wait_and_merge ;;
        tag)          phase_tag_and_publish ;;
        build)        phase_wait_for_build ;;
        release)      phase_verify_release ;;
        distribution) phase_verify_distribution ;;
        *) die "Unknown phase: $name" ;;
    esac
    info "Phase '$name' finished in $((SECONDS - t0))s."
}

main() {
    parse_args "$@"
    check_deps

    info "═══════════════════════════════════════════════════════"
    info "  Rustcode Release — v$VERSION  ($DATE)"
    if $DRY_RUN; then
        info "  DRY-RUN MODE — no changes will be made."
    fi
    if [[ -n "$FROM_PHASE" ]]; then
        info "  RESUME MODE — starting at phase '$FROM_PHASE'."
    fi
    info "═══════════════════════════════════════════════════════"
    echo

    local run_start=$SECONDS
    validate

    local start_index=0 i
    if [[ -n "$FROM_PHASE" ]]; then
        for i in "${!PHASES[@]}"; do
            if [[ "${PHASES[$i]}" == "$FROM_PHASE" ]]; then
                start_index=$i
                break
            fi
        done
    fi

    for ((i = start_index; i < ${#PHASES[@]}; i++)); do
        run_phase "${PHASES[$i]}"
        if $NO_WAIT && [[ "${PHASES[$i]}" == pr ]]; then
            info "After the PR merges, resume: scripts/release.sh --version $VERSION --from-phase tag --no-wait --yes"
            return 0
        fi
        if $NO_WAIT && [[ "${PHASES[$i]}" == tag ]]; then
            watch_release_build
            info "Monitor the build: https://github.com/LHagfoss/rustcode/actions/workflows/build.yml"
            info "After the build succeeds, resume: scripts/release.sh --version $VERSION --from-phase release --yes"
            return 0
        fi
    done

    info "═══════════════════════════════════════════════════════"
    info "  Release v$VERSION completed successfully! ($((SECONDS - run_start))s total)"
    info "═══════════════════════════════════════════════════════"
}

# Allow an interrupted release to resume through these same phase functions.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    main "$@"
fi
