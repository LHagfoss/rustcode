#!/usr/bin/env bash
# Fail if the TUI render layer references core paths outside the frontend seam.
#
# Usage: scripts/check-frontend-seam.sh [--allowlist FILE] [PATH...]
# Defaults to scripts/frontend-seam-allowlist.txt and the TUI render layer
# (rustcode/tui/src/ui + rustcode/tui/src/inline_terminal.rs). The event loop
# under rustcode/tui/src/runtime is intentionally out of scope: it moves with
# the frontend and drives turns directly by design.
set -euo pipefail

script_dir="$(cd "$(dirname "$0")" && pwd -P)"
repo_root="$(cd "$script_dir/.." && pwd -P)"
allowlist="$script_dir/frontend-seam-allowlist.txt"
paths=()
while (($# > 0)); do
    case "$1" in
        --allowlist)
            (($# >= 2)) || { echo "check-frontend-seam: --allowlist requires a file" >&2; exit 2; }
            allowlist="$2"
            shift 2
            ;;
        --)
            shift
            while (($# > 0)); do paths+=("$1"); shift; done
            ;;
        -*)
            echo "check-frontend-seam: unknown flag: $1" >&2
            exit 2
            ;;
        *)
            paths+=("$1")
            shift
            ;;
    esac
done
if ((${#paths[@]} == 0)); then
    paths=("$repo_root/rustcode/tui/src/ui" "$repo_root/rustcode/tui/src/inline_terminal.rs")
fi
[[ -f "$allowlist" ]] || { echo "check-frontend-seam: allow-list not found: $allowlist" >&2; exit 2; }
# Plain grep, not ripgrep: the guard must run on bare CI images with no
# extra dependencies (ripgrep is not preinstalled on ubuntu-24.04 runners).
command -v grep >/dev/null 2>&1 || { echo "check-frontend-seam: grep is not installed" >&2; exit 2; }
for path in "${paths[@]}"; do
    [[ -e "$path" ]] || { echo "check-frontend-seam: path not found: $path" >&2; exit 2; }
done

observed="$(mktemp)"
allowed="$(mktemp)"
search_stderr="$(mktemp)"
trap 'rm -f -- "$observed" "$allowed" "$search_stderr"' EXIT INT TERM

set +e
grep -R -h -o -E --include='*.rs' 'crate::[A-Za-z_:]+|terminal_agent::[a-z_]+(::[a-z_]+)?|rustcode_[a-z_]+::[a-z_]+' "${paths[@]}" 2>"$search_stderr" \
    | sed -E -e 's/^(crate::(ui|runtime|inline_terminal|run|cli))::.*/\1/' -e 's/^terminal_agent::controller::.*/terminal_agent::controller/' -e 's/^((crate::[a-z_]+|terminal_agent::[a-z_]+|rustcode_[a-z_]+)(::[a-z_]+)?).*/\1/' \
    | sort -u >"$observed"
pipeline_status=("${PIPESTATUS[@]}")
set -e
if ((pipeline_status[0] > 1)); then
    echo "check-frontend-seam: search failed (grep exit ${pipeline_status[0]}):" >&2
    cat "$search_stderr" >&2
    exit 2
fi

grep -vE '^\s*(#|$)' "$allowlist" | sed -E 's/[[:space:]]+//g' | sort -u >"$allowed"

violations="$(comm -23 "$observed" "$allowed" || true)"
if [[ -n "$violations" ]]; then
    echo "check-frontend-seam: TUI reaches past the frontend seam:" >&2
    while IFS= read -r line; do
        [[ -n "$line" ]] && printf '  %s\n' "$line" >&2
    done <<<"$violations"
    echo "Route the use through terminal_agent::controller or extend $allowlist." >&2
    exit 1
fi

count="$(wc -l <"$observed" | tr -d ' ')"
echo "check-frontend-seam: clean ($count referenced paths, all allow-listed)"
