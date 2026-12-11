#!/usr/bin/env bash
# RustCode Installer for macOS and Linux
# Usage: curl -fsSL https://rustcode.lhagfoss.com/install.sh | bash
#        curl -fsSL https://rustcode.lhagfoss.com/install.sh | bash -s -- --no-app
#
# Installs the RustCode orchestrator CLI (`rc`) and the RustCode desktop app
# (macOS: /Applications/RustCode.app; Linux: a system-WebKitGTK app when
# available, otherwise AppImage, or .deb with --deb). Pass --with-harness to
# also install the standalone `rustcode` TUI/harness binary. Downloads are
# checksum-verified. Run with --help for the options; docs/install.md has the
# details.

set -euo pipefail

REPO="LHagfoss/rustcode"
APP_BUNDLE_ID="com.lhagfoss.rustcode.desktop"
SKIP_PROMPTS=0
PRODUCT_SELECTED=0
ACTION_SELECTED=0
TTY_OPEN=0
TTY_STATE=""
TMP_DIR=""
STEP_PID=""
INSTALLED_SUMMARY=""
INSTALL_CLI=1
INSTALL_APP=1
INSTALL_HARNESS="${RUSTCODE_WITH_HARNESS:-0}"
USE_DEB=0
LINUX_APP_FORMAT=auto
CLI_SHARED=0
BIN_DIR=""
# A release to install instead of the latest one ("1.31.4" or "v1.31.4").
VERSION="${RUSTCODE_VERSION:-}"
# A directory with release assets and their SHA256SUMS, used instead of
# GitHub, to test the installer without a release (docs/install.md).
ARTIFACTS="${RUSTCODE_INSTALL_ARTIFACTS:-}"

usage() {
    cat <<'USAGE'
Install the RustCode orchestrator CLI (`rc`) and desktop app from the latest
GitHub release, or from the release --version names.
Linux uses the smaller system-WebKitGTK app when WebKitGTK 4.1 is available,
otherwise AppImage. The system app and CLI share one engine.

Options:
  --yes           Use defaults without prompting.
  --no-app        Install only the CLI.
  --no-cli        Install only the desktop app.
  --with-harness  Also install the standalone `rustcode` TUI/harness binary.
  --deb           Linux: install the desktop app's .deb with dpkg (asks for
                  sudo) instead of the AppImage.
  --system-webkit Linux: require the smaller app using system WebKitGTK 4.1.
  --appimage      Linux: bundle the web view instead of using system libraries.
  --bin-dir DIR   Install the CLI to DIR (default /usr/local/bin when
                  writable, else ~/.local/bin).
  --version X.Y.Z Install that release instead of the latest one.
  -h, --help      Show this help.

Environment:
  RUSTCODE_VERSION=X.Y.Z           The same as --version.
  RUSTCODE_WITH_HARNESS=1          The same as --with-harness.
  RUSTCODE_INSTALL_ARTIFACTS=DIR   Install from DIR (release asset names and a
                                   SHA256SUMS) instead of downloading.
USAGE
}

while [ $# -gt 0 ]; do
    case "$1" in
        --yes) SKIP_PROMPTS=1 ;;
        --no-app) INSTALL_APP=0; PRODUCT_SELECTED=1 ;;
        --no-cli) INSTALL_CLI=0; PRODUCT_SELECTED=1 ;;
        --with-harness) INSTALL_HARNESS=1; PRODUCT_SELECTED=1 ;;
        --deb) USE_DEB=1; PRODUCT_SELECTED=1 ;;
        --system-webkit) LINUX_APP_FORMAT=system; PRODUCT_SELECTED=1 ;;
        --appimage) LINUX_APP_FORMAT=appimage; PRODUCT_SELECTED=1 ;;
        --bin-dir)
            [ $# -ge 2 ] || { echo "--bin-dir needs a directory" >&2; exit 2; }
            BIN_DIR="$2"
            shift
            ;;
        --bin-dir=*) BIN_DIR="${1#--bin-dir=}" ;;
        --version)
            [ $# -ge 2 ] || { echo "--version needs a release, like 1.31.4" >&2; exit 2; }
            VERSION="$2"
            shift
            ;;
        --version=*) VERSION="${1#--version=}" ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
    esac
    shift
done
if [ "$USE_DEB" = 1 ] && [ "$LINUX_APP_FORMAT" != auto ]; then
    echo "--deb cannot be combined with --system-webkit or --appimage." >&2
    exit 2
fi
if [ "$INSTALL_CLI" = 0 ] && [ "$INSTALL_APP" = 0 ] && [ "$INSTALL_HARNESS" = 0 ]; then
    echo "Nothing to install: --no-app and --no-cli together without --with-harness." >&2
    exit 2
fi
if [ -n "$VERSION" ]; then
    VERSION="${VERSION#v}"
    # Digits and dots, with an optional prerelease suffix (1.32.0-beta.2).
    if ! printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'; then
        echo "--version must look like 1.31.4, not ${VERSION}" >&2
        exit 2
    fi
fi
[ -z "${RUSTCODE_WITH_HARNESS:-}" ] || PRODUCT_SELECTED=1
[ -z "$VERSION" ] || ACTION_SELECTED=1

COLOR_RESET="\033[0m"
COLOR_BOLD="\033[1m"
COLOR_GREEN="\033[32m"
COLOR_CYAN="\033[36m"
COLOR_YELLOW="\033[33m"
COLOR_RED="\033[31m"

if [ ! -t 1 ] || [ "${TERM:-dumb}" = dumb ] || [ "${NO_COLOR+x}" = x ]; then
    COLOR_RESET="" COLOR_BOLD="" COLOR_GREEN="" COLOR_CYAN="" COLOR_YELLOW="" COLOR_RED=""
fi

restore_terminal() {
    if [ "$TTY_OPEN" = 1 ]; then
        [ -z "$TTY_STATE" ] || stty "$TTY_STATE" <&3 || true
        printf '\033[?25h' >&3
    fi
    if terminal_supports_animation; then printf '\033[?25h'; fi
}

cleanup() {
    restore_terminal
    if [ -n "$STEP_PID" ]; then
        kill "$STEP_PID" 2>/dev/null || true
        wait "$STEP_PID" 2>/dev/null || true
    fi
    [ -z "$TMP_DIR" ] || rm -rf "$TMP_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

info() {
    printf "${COLOR_CYAN}${COLOR_BOLD}==>${COLOR_RESET} %s\n" "$*"
}

success() {
    printf "${COLOR_GREEN}${COLOR_BOLD}==>${COLOR_RESET} %s\n" "$*"
}

warn() {
    printf "${COLOR_YELLOW}${COLOR_BOLD}Warning:${COLOR_RESET} %s\n" "$*"
}

error() {
    printf "${COLOR_RED}${COLOR_BOLD}Error:${COLOR_RESET} %s\n" "$*" >&2
    exit 1
}

terminal_supports_animation() {
    [[ -t 1 && "${TERM:-dumb}" != "dumb" && -z "${CI+x}" ]]
}

spinner_frame() {
    case "$(( $1 % 4 ))" in
        0) printf '|' ;;
        1) printf '/' ;;
        2) printf '-' ;;
        *) printf '\\' ;;
    esac
}

run_with_spinner() {
    local message="$1"
    shift

    if ! terminal_supports_animation; then
        info "$message"
        "$@"
        return
    fi

    "$@" &
    STEP_PID=$!
    local step=0 frame command_status width
    width="$(tput cols 2>/dev/null || printf 80)"
    case "$width" in ''|*[!0-9]*) width=80 ;; esac
    width=$((width > 6 ? width - 6 : 1))
    printf '\033[?25l'
    while kill -0 "$STEP_PID" 2>/dev/null; do
        frame="$(spinner_frame "$step")"
        printf "\r\033[K${COLOR_CYAN}%s${COLOR_RESET} %.*s" "$frame" "$width" "$message"
        step=$((step + 1))
        sleep 0.08
    done
    if wait "$STEP_PID"; then command_status=0; else command_status=$?; fi
    STEP_PID=""
    printf '\r\033[K\033[?25h'
    if [ "$command_status" = 0 ]; then
        printf "${COLOR_GREEN}✓${COLOR_RESET} %.*s\n" "$width" "$message"
    fi
    return "$command_status"
}

download() {
    local url="$1"
    local destination="$2"
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL "$url" -o "$destination"
    elif command -v wget >/dev/null 2>&1; then
        wget -qO "$destination" "$url"
    else
        error "Neither curl nor wget was found."
    fi
}

# A release asset by name: copied from RUSTCODE_INSTALL_ARTIFACTS, else
# downloaded from the release.
fetch_asset() {
    local name="$1"
    local destination="$2"
    if [ -n "$ARTIFACTS" ]; then
        [ -f "${ARTIFACTS}/${name}" ] || return 1
        cp "${ARTIFACTS}/${name}" "$destination"
    else
        download "https://github.com/${REPO}/releases/download/${LATEST_TAG}/${name}" "$destination"
    fi
}

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print tolower($1)}'
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{print tolower($1)}'
    else
        return 1
    fi
}

# The checksum of the one well-formed SHA256SUMS entry for an asset.
manifest_checksum() {
    awk -v asset="$1" '
        {
            filename = $2
            sub(/^\*/, "", filename)
            if (filename == asset) {
                if (NF != 2) {
                    malformed = 1
                    next
                }
                count++
                checksum = tolower($1)
            }
        }
        END {
            # mawk (Debian/Ubuntu default) has no {n} intervals.
            if (malformed || count != 1 || length(checksum) != 64 || checksum ~ /[^0-9a-f]/) {
                exit 1
            }
            print checksum
        }
    ' "$2"
}

# v0.36.0 predates the published SHA256SUMS asset. Keep this exact, one-release
# migration mapping so existing installers remain verifiable until the next tag.
legacy_checksum() {
    case "$1:$2" in
        "v0.36.0:rustcode-linux-x86_64.tar.gz")
            echo "3b469813d0c144bc9a20851116f60f3e8c0b9de4bdadb4a69c6cbc294962edb2"
            ;;
        "v0.36.0:rustcode-macos-aarch64.tar.gz")
            echo "ee34d580ebe45be9d0bd53265e1dd27cb4709a30378e7234dd44c9256af46568"
            ;;
        "v0.36.0:rustcode-windows-x86_64.zip")
            echo "dea6a42383dea5f04baa36f78e373b7faf0db303c084882e3dbb3d8d5d4a3786"
            ;;
        *)
            return 1
            ;;
    esac
}

# Detect OS
OS="$(uname -s)"
case "$OS" in
    Darwin)
        TARGET_OS="macos"
        ;;
    Linux)
        TARGET_OS="linux"
        ;;
    *)
        error "Unsupported operating system: $OS. For Windows, please run install.ps1 in PowerShell."
        ;;
esac

# Detect Architecture
ARCH="$(uname -m)"
case "$ARCH" in
    x86_64|amd64)
        TARGET_ARCH="x86_64"
        ;;
    arm64|aarch64)
        TARGET_ARCH="aarch64"
        ;;
    *)
        error "Unsupported architecture: $ARCH"
        ;;
esac

# Match GitHub Release asset name
if [ "$TARGET_OS" = "macos" ]; then
    if [ "$TARGET_ARCH" = "aarch64" ]; then
        ASSET_NAME="rustcode-macos-aarch64.tar.gz"
    else
        error "Intel macOS is not distributed via prebuilt binaries. Build from source instead: cargo install --path rustcode/cli"
    fi
elif [ "$TARGET_OS" = "linux" ]; then
    # Release binaries link against glibc; musl systems (Alpine, Void musl)
    # cannot run them.
    if ldd --version 2>&1 | grep -qi musl; then
        error "Prebuilt Linux binaries need glibc; this system uses musl. Build from source instead: cargo install --path rustcode/cli"
    fi
    ASSET_NAME="rustcode-linux-${TARGET_ARCH}.tar.gz"
fi

if [ -n "$ARTIFACTS" ]; then
    [ -d "$ARTIFACTS" ] || error "RUSTCODE_INSTALL_ARTIFACTS=${ARTIFACTS} is not a directory."
    ARTIFACTS="$(cd "$ARTIFACTS" && pwd)"
    LATEST_TAG="(local artifacts in ${ARTIFACTS})"
    info "Installing from ${ARTIFACTS} instead of GitHub."
elif [ -n "$VERSION" ]; then
    # A named release needs no lookup; a tag that does not exist fails at
    # SHA256SUMS below with the tag in the message.
    LATEST_TAG="v${VERSION}"
    info "Installing release ${LATEST_TAG} for ${TARGET_OS}-${TARGET_ARCH}..."
else
    info "Detecting latest release for ${TARGET_OS}-${TARGET_ARCH}..."

    # Fetch latest release tag
    LATEST_TAG=""
    if command -v curl >/dev/null 2>&1; then
        LATEST_TAG=$(curl -s "https://api.github.com/repos/${REPO}/releases/latest" | grep '"tag_name":' | sed -E 's/.*"([^"]+)".*/\1/' || true)
        if [ -z "$LATEST_TAG" ]; then
            # Fallback to redirect URL inspection
            LATEST_TAG=$(curl -s -L -I -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" | sed -E 's/.*\/tag\///' || true)
        fi
    elif command -v wget >/dev/null 2>&1; then
        LATEST_TAG=$(wget -qO- "https://api.github.com/repos/${REPO}/releases/latest" | grep '"tag_name":' | sed -E 's/.*"([^"]+)".*/\1/' || true)
    else
        error "Neither curl nor wget was found."
    fi

    if [ -z "$LATEST_TAG" ]; then
        error "Could not determine the latest release tag from GitHub."
    fi
fi

TMP_DIR="$(mktemp -d)"

MANIFEST_NAME="SHA256SUMS"
MANIFEST_PATH="${TMP_DIR}/${MANIFEST_NAME}"
HAVE_MANIFEST=1
if ! run_with_spinner "Fetching ${MANIFEST_NAME} for ${LATEST_TAG}..." fetch_asset "$MANIFEST_NAME" "$MANIFEST_PATH"; then
    HAVE_MANIFEST=0
    # Every release a version can name publishes SHA256SUMS: without it the
    # release itself is missing.
    if [ -n "$VERSION" ] && [ -z "$ARTIFACTS" ] && ! legacy_checksum "$LATEST_TAG" "$ASSET_NAME" >/dev/null; then
        error "RustCode ${LATEST_TAG} was not found: https://github.com/${REPO}/releases/tag/${LATEST_TAG}"
    fi
fi

# Fetch an asset into TMP_DIR and check it against SHA256SUMS, setting
# VERIFIED_PATH. Returns 1 when it cannot be fetched; a bad checksum exits.
VERIFIED_PATH=""
fetch_verified() {
    local name="$1"
    local path="${TMP_DIR}/${name}"
    local expected actual
    if ! run_with_spinner "Downloading ${name}..." fetch_asset "$name" "$path"; then
        return 1
    fi
    if [ "$HAVE_MANIFEST" = 1 ]; then
        expected="$(manifest_checksum "$name" "$MANIFEST_PATH")" || error "SHA256SUMS has no single valid entry for ${name}."
    elif expected="$(legacy_checksum "$LATEST_TAG" "$name")"; then
        warn "${MANIFEST_NAME} is unavailable for ${LATEST_TAG}; using the embedded official one-release migration checksum."
    else
        error "Could not download ${MANIFEST_NAME} for ${LATEST_TAG}; refusing to install an unverified archive."
    fi
    actual="$(sha256_of "$path")" || error "Neither sha256sum nor shasum was found; refusing to install an unverified archive."
    if [ "$expected" != "$actual" ]; then
        error "SHA-256 mismatch for ${name}; refusing to install it."
    fi
    VERIFIED_PATH="$path"
}

# The one asset in SHA256SUMS matching an extended regex, e.g. the desktop
# app, whose name carries the version.
manifest_asset() {
    [ "$HAVE_MANIFEST" = 1 ] || return 1
    local found
    found="$(awk '{ name = $2; sub(/^\*/, "", name); print name }' "$MANIFEST_PATH" | grep -E "$1" || true)"
    [ -n "$found" ] && [ "$(printf '%s\n' "$found" | wc -l | tr -d ' ')" = 1 ] || return 1
    printf '%s\n' "$found"
}

select_cli_directory() {
    if [ -n "$BIN_DIR" ]; then
        INSTALL_DIR="$BIN_DIR"
    elif [ -w /usr/local/bin ]; then
        INSTALL_DIR=/usr/local/bin
    else
        INSTALL_DIR="${HOME}/.local/bin"
    fi
    mkdir -p "$INSTALL_DIR"
    INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
    TARGET_EXE="${INSTALL_DIR}/rc"
}

# The web app a hub serves to a browser, in share/rustcode/web beside the
# CLI's bin/, where the engine looks for it. Releases before it was published
# have no entry, and a failure here leaves the CLI installed.
install_web() {
    local share target stage
    manifest_asset '^rustcode-web\.tar\.gz$' >/dev/null || return 0
    if ! fetch_verified rustcode-web.tar.gz; then
        warn "Could not download the web app; a hub will not serve it in a browser."
        return 0
    fi
    share="$(dirname "$INSTALL_DIR")/share/rustcode"
    target="${share}/web"
    if ! mkdir -p "$share" 2>/dev/null || ! stage="$(mktemp -d "${share}/.web.XXXXXX" 2>/dev/null)"; then
        warn "Could not write ${share}; a hub will not serve the web app in a browser."
        return 0
    fi
    if ! tar -xzf "$VERIFIED_PATH" -C "$stage" || [ ! -f "${stage}/index.html" ]; then
        rm -rf "$stage"
        warn "Could not extract the web app."
        return 0
    fi
    chmod 755 "$stage"
    rm -rf "$target"
    mv "$stage" "$target"
}

install_cli() {
    local archive extracted cli_asset
    cli_asset="rc-${ASSET_NAME#rustcode-}"
    if manifest_asset "^${cli_asset//./\\.}$" >/dev/null && fetch_verified "$cli_asset"; then
        archive="$VERIFIED_PATH"
    elif [ -n "$VERSION" ] && version_before "$VERSION" 1.45.0 && fetch_verified "$ASSET_NAME"; then
        archive="$VERIFIED_PATH"
    else
        if [ "$ASSET_NAME" = "rustcode-linux-aarch64.tar.gz" ]; then
            error "RustCode ${LATEST_TAG} has no Linux ARM64 binary (published from v0.79.0). Build from source instead: cargo install --path rustcode/cli"
        fi
        error "Could not download ${cli_asset}."
    fi

    mkdir -p "${TMP_DIR}/cli"
    if ! run_with_spinner "Extracting archive..." tar -xzf "$archive" -C "${TMP_DIR}/cli"; then
        error "Could not extract ${archive}."
    fi

    local binary_name=rc
    if [ "$cli_asset" != "$(basename "$archive")" ]; then binary_name=rustcode; fi
    extracted="$(find "${TMP_DIR}/cli" -type f \( -name "$binary_name" -o -name "$binary_name-${TARGET_OS}-${TARGET_ARCH}" \) | head -n 1)"
    if [ -z "$extracted" ]; then
        error "Extracted archive did not contain rc binary."
    fi

    chmod +x "$extracted"

    select_cli_directory

    if ! run_with_spinner "Installing to ${TARGET_EXE}..." cp "$extracted" "$TARGET_EXE"; then
        error "Could not install RustCode to ${TARGET_EXE}."
    fi
    chmod +x "$TARGET_EXE"

    # Keep one code-signing identity across updates when the user has set up the
    # local certificate (scripts/macos-stable-signature.sh); otherwise macOS
    # Keychain asks for the login password again after every update.
    if [ "$(uname -s)" = "Darwin" ] && command -v codesign >/dev/null 2>&1; then
        if codesign --force --sign "RustCode Local Signing" --identifier org.rustcode.cli "$TARGET_EXE" >/dev/null 2>&1; then
            success "Signed with the local \"RustCode Local Signing\" certificate."
        fi
    fi

    success "RustCode ${LATEST_TAG} installed successfully to ${TARGET_EXE}!"
    INSTALLED_SUMMARY="${INSTALLED_SUMMARY}App CLI: ${TARGET_EXE} — run rc --help"$'\n'
    install_web

    # Check PATH
    case ":$PATH:" in
        *":${INSTALL_DIR}:"*)
            ;;
        *)
            warn "${INSTALL_DIR} is not in your PATH."
            echo ""
            echo "Add it to your shell configuration file:"
            echo ""
            CURRENT_SHELL="$(basename "${SHELL:-/bin/bash}")"
            case "$CURRENT_SHELL" in
                zsh)
                    echo "    echo 'export PATH=\"${INSTALL_DIR}:\$PATH\"' >> ~/.zshrc"
                    echo "    source ~/.zshrc"
                    ;;
                fish)
                    echo "    fish_add_path ${INSTALL_DIR}"
                    ;;
                *)
                    echo "    echo 'export PATH=\"${INSTALL_DIR}:\$PATH\"' >> ~/.bashrc"
                    echo "    source ~/.bashrc"
                    ;;
            esac
            echo ""
            ;;
    esac

    # A previous Cargo or system install can appear earlier in PATH than the
    # freshly installed binary. Detect that explicitly so the user does not keep
    # invoking an older updater after a successful installation.
    RESOLVED_RUSTCODE="$(command -v rc 2>/dev/null || true)"
    if [ -n "$RESOLVED_RUSTCODE" ] && [ "$RESOLVED_RUSTCODE" != "$TARGET_EXE" ]; then
        warn "Your shell currently resolves rc to ${RESOLVED_RUSTCODE}."
        echo "Run '${TARGET_EXE} --version' now, or put '${INSTALL_DIR}' before it in PATH."
        echo "Then refresh the shell command cache with 'hash -r' or 'rehash'."
    fi
}

install_harness() {
    local archive extracted harness_exe
    if fetch_verified "$ASSET_NAME"; then
        archive="$VERIFIED_PATH"
    else
        error "Could not download standalone harness ${ASSET_NAME}."
    fi

    mkdir -p "${TMP_DIR}/harness"
    if ! run_with_spinner "Extracting standalone harness archive..." tar -xzf "$archive" -C "${TMP_DIR}/harness"; then
        error "Could not extract ${archive}."
    fi

    extracted="$(find "${TMP_DIR}/harness" -type f -name "rustcode*" ! -name "*.tar.gz" | head -n 1)"
    if [ -z "$extracted" ]; then
        error "Extracted archive did not contain rustcode binary."
    fi

    chmod +x "$extracted"
    select_cli_directory
    harness_exe="${INSTALL_DIR}/rustcode"

    # The harness takes the name the server CLI had before 1.45.0. A service
    # still running that CLI would fail at its next start once the harness is
    # there: point it at rc first, and never write over it while it runs it.
    migrate_server_service "${TARGET_EXE:-}"
    if service_runs "$harness_exe" && is_server_cli "$harness_exe"; then
        warn "NOT installing the standalone harness to ${harness_exe}."
        warn "The RustCode server service still runs ${harness_exe}, the server CLI from before 1.45.0. The harness has no 'server' command, so the service would fail at its next start."
        warn "Install rc (run this installer without --no-cli), or run 'rc server install', then install the harness again."
        return 0
    fi

    if ! run_with_spinner "Installing to ${harness_exe}..." cp "$extracted" "$harness_exe"; then
        error "Could not install standalone harness to ${harness_exe}."
    fi
    chmod +x "$harness_exe"
    INSTALLED_SUMMARY="${INSTALLED_SUMMARY}Harness: ${harness_exe} — run rustcode"$'\n'

    if [ "$(uname -s)" = "Darwin" ] && command -v codesign >/dev/null 2>&1; then
        if codesign --force --sign "RustCode Local Signing" --identifier org.rustcode.harness "$harness_exe" >/dev/null 2>&1; then
            success "Signed standalone harness with the local \"RustCode Local Signing\" certificate."
        fi
    fi

    success "RustCode standalone harness ${LATEST_TAG} installed successfully to ${harness_exe}!"
}

# --- The server service an older release installed --------------------------
#
# Before 1.45.0 the app's CLI was `rustcode`, and `rustcode server install`
# wrote a service that runs `rustcode server run --service`. Since 1.45.0
# `rustcode` is the standalone harness, which has no `server` command: once
# the harness (or nothing) is at that path, the service fails at its next
# start with "unrecognized subcommand 'server'", and until then the old server
# keeps running from the deleted file, too old for the apps that talk to it.
# After installing `rc`, such a service is pointed at it and restarted.

# The program a systemd unit's `ExecStart=` runs: its first word, unquoted.
unit_program() {
    local line command
    line="$(grep -m1 '^[[:space:]]*ExecStart=' "$1" 2>/dev/null)" || return 1
    command="${line#*ExecStart=}"
    case "$command" in
        \"*)
            command="${command#\"}"
            command="${command%%\"*}"
            command="${command//%%/%}"
            printf '%s\n' "${command//\$\$/\$}"
            ;;
        *) printf '%s\n' "${command%%[[:space:]]*}" ;;
    esac
}

# The arguments after the program on a unit's `ExecStart=` line.
unit_arguments() {
    local line command
    line="$(grep -m1 '^[[:space:]]*ExecStart=' "$1" 2>/dev/null)" || return 1
    command="${line#*ExecStart=}"
    case "$command" in
        \"*)
            command="${command#\"}"
            printf '%s\n' "${command#*\"}"
            ;;
        *[[:space:]]*) printf ' %s\n' "${command#*[[:space:]]}" ;;
        *) printf '\n' ;;
    esac
}

# One word of a systemd command line, quoted as `rc server install` writes it.
systemd_word() {
    local value="$1"
    case "$value" in
        ''|*[!A-Za-z0-9_./:=@+,-]*)
            value="${value//\\/\\\\}"
            value="${value//\"/\\\"}"
            value="${value//\%/%%}"
            value="${value//\$/\$\$}"
            printf '"%s"' "$value"
            ;;
        *) printf '%s' "$value" ;;
    esac
}

# Whether a service running `$1` must be pointed at the `rc` in `$2`: a
# `rustcode` from before the rename, or a program that is gone.
legacy_service_program() {
    [ -n "$1" ] && [ "$1" != "$2" ] || return 1
    [ "$(basename "$1")" = rustcode ] || [ ! -e "$1" ]
}

# Whether `$1` is the app's CLI from before the rename, which still serves:
# the harness has no `server` command.
is_server_cli() {
    [ -x "$1" ] && "$1" server --help >/dev/null 2>&1
}

systemd_unit_dir() {
    printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
}

# Point every RustCode server unit that runs a legacy program at `$1`, and
# restart it onto `rc`: now when the old program cannot serve any more (the
# server it started is already lost), else through `rc server restart
# --when-idle` in the background, so no running turn is cut off.
migrate_systemd_units() {
    local rc="$1" unit program arguments name stage
    for unit in "$(systemd_unit_dir)"/rustcode-server*.service; do
        [ -f "$unit" ] || continue
        program="$(unit_program "$unit")" || continue
        legacy_service_program "$program" "$rc" || continue
        arguments="$(unit_arguments "$unit")"
        name="$(basename "$unit")"
        stage="$(mktemp "${unit}.XXXXXX")" || { warn "Could not rewrite ${unit}."; continue; }
        if ! EXEC_START="ExecStart=$(systemd_word "$rc")${arguments}" awk '
                !done && /^[[:space:]]*ExecStart=/ { print ENVIRON["EXEC_START"]; done = 1; next }
                { print }' "$unit" > "$stage" \
            || ! chmod 600 "$stage" || ! mv -f "$stage" "$unit"; then
            rm -f "$stage"
            warn "Could not rewrite ${unit}; run 'rc server install' to repair it."
            continue
        fi
        warn "The RustCode server service ${name} ran ${program}, which is no longer the server CLI (since 1.45.0 it is rc). It now runs ${rc}."
        if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user daemon-reload >/dev/null 2>&1; then
            warn "Could not reach the systemd user manager. Run: systemctl --user daemon-reload && systemctl --user restart ${name}"
            continue
        fi
        if is_server_cli "$program"; then
            nohup "$rc" server restart --when-idle --yes >/dev/null 2>&1 &
            success "The server restarts onto rc once no turn is running."
        elif systemctl --user restart "$name" >/dev/null 2>&1; then
            success "Restarted ${name} on rc."
        else
            warn "Could not restart ${name}. Run: systemctl --user restart ${name}"
        fi
    done
}

# Point a server service an older release installed at the `rc` in `$1`.
migrate_server_service() {
    local rc="${1:-}"
    [ -n "$rc" ] && [ -x "$rc" ] || return 0
    case "$(uname -s)" in
        Linux) migrate_systemd_units "$rc" ;;
        Darwin)
            # launchd agents are rc's to rewrite: it reads and reloads them
            # the way it wrote them. An rc without the command says so.
            local agent found=0
            for agent in "$HOME"/Library/LaunchAgents/no.rustcode.server*.plist; do
                [ -f "$agent" ] && grep -q '/rustcode</string>' "$agent" && found=1
            done
            if [ "$found" = 1 ] && ! "$rc" server repair; then
                warn "Could not repair the RustCode server service; run 'rc server install'."
            fi
            ;;
    esac
}

# Whether a RustCode server service still runs the program at `$1`.
service_runs() {
    local unit agent
    case "$(uname -s)" in
        Linux)
            for unit in "$(systemd_unit_dir)"/rustcode-server*.service; do
                [ -f "$unit" ] && [ "$(unit_program "$unit")" = "$1" ] && return 0
            done
            ;;
        Darwin)
            for agent in "$HOME"/Library/LaunchAgents/no.rustcode.server*.plist; do
                [ -f "$agent" ] && grep -qF "<string>$1</string>" "$agent" && return 0
            done
            ;;
    esac
    return 1
}

LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

app_is_running() {
    [ "$(osascript -e "application id \"${APP_BUNDLE_ID}\" is running" 2>/dev/null)" = "true" ]
}

# Ask a running RustCode (this app or the SwiftUI one it replaces, which share
# the bundle id) to quit, and wait for it.
quit_running_app() {
    app_is_running || return 0
    info "Quitting the running RustCode..."
    osascript -e "tell application id \"${APP_BUNDLE_ID}\" to quit" >/dev/null 2>&1 || true
    local waited=0
    while app_is_running; do
        if [ "$waited" -ge 30 ]; then
            error "RustCode is still running. Quit it, then run the installer again."
        fi
        sleep 0.5
        waited=$((waited + 1))
    done
}

# Move an app to the Trash, never delete it, so the old one can be put back.
move_to_trash() {
    local path="$1"
    if [ -x /usr/bin/trash ] && /usr/bin/trash "$path" >/dev/null 2>&1; then
        return 0
    fi
    if osascript -e "tell application \"Finder\" to delete (POSIX file \"${path}\" as alias)" >/dev/null 2>&1; then
        return 0
    fi
    local trashed
    trashed="${HOME}/.Trash/$(basename "$path" .app) $(date +%Y-%m-%d\ %H.%M.%S).app"
    mkdir -p "${HOME}/.Trash" && mv "$path" "$trashed"
}

# Sign a copy of the downloaded app with the local "RustCode Local Signing"
# certificate (scripts/macos-stable-signature.sh), the way the app's own updater
# does (apps/desktop/src-tauri/src/updater.rs `locally_signed_bundle`). An
# ad-hoc bundle's identity is the hash of that build, so Keychain asks for the
# login password again for every stored item after each install. Prints the
# bundle to install: the signed copy, or the original when there is no
# certificate or signing fails.
locally_signed_app() {
    local original="$1" copy desktop="com.lhagfoss.rustcode.desktop"
    if ! security find-certificate -c "RustCode Local Signing" >/dev/null 2>&1; then
        printf '%s\n' "$original"
        return 0
    fi
    copy="${TMP_DIR}/signed/RustCode.app"
    mkdir -p "${TMP_DIR}/signed"
    local engine_bin="rc"
    [ -x "${original}/Contents/MacOS/rc" ] || engine_bin="rustcode"
    if ditto "$original" "$copy" \
        && codesign --force --sign "RustCode Local Signing" --identifier org.rustcode.cli "${copy}/Contents/MacOS/${engine_bin}" >/dev/null 2>&1 \
        && codesign --force --sign "RustCode Local Signing" --identifier "$desktop" "${copy}/Contents/MacOS/rustcode-desktop" >/dev/null 2>&1 \
        && codesign --force --sign "RustCode Local Signing" --identifier "$desktop" "$copy" >/dev/null 2>&1 \
        && codesign --verify --deep --strict "$copy" >/dev/null 2>&1; then
        success "Signed RustCode.app with the local \"RustCode Local Signing\" certificate." >&2
        printf '%s\n' "$copy"
    else
        warn "Could not sign RustCode.app with the local certificate; installing it as downloaded." >&2
        printf '%s\n' "$original"
    fi
}

install_app_macos() {
    local name zip app id dest_dir dest
    if ! name="$(manifest_asset '^RustCode-[0-9][^ ]*-macos-aarch64\.app\.zip$')"; then
        warn "Release ${LATEST_TAG} has no desktop app for macOS; skipping it."
        return 0
    fi
    fetch_verified "$name" || error "Could not download ${name}."
    zip="$VERIFIED_PATH"

    mkdir -p "${TMP_DIR}/app"
    run_with_spinner "Unpacking ${name}..." ditto -x -k "$zip" "${TMP_DIR}/app" || error "Could not unpack ${name}."
    app="${TMP_DIR}/app/RustCode.app"
    [ -f "${app}/Contents/Info.plist" ] || error "${name} has no RustCode.app."
    id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${app}/Contents/Info.plist" 2>/dev/null || true)"
    [ "$id" = "$APP_BUNDLE_ID" ] || error "${name} is not the RustCode app (bundle id ${id:-missing})."
    codesign --verify --deep --strict "$app" >/dev/null 2>&1 || error "RustCode.app in ${name} has an invalid code signature."
    app="$(locally_signed_app "$app")"

    if [ -w /Applications ]; then
        dest_dir="/Applications"
    else
        dest_dir="${HOME}/Applications"
        mkdir -p "$dest_dir"
        warn "/Applications is not writable; installing to ${dest_dir}."
    fi
    dest="${dest_dir}/RustCode.app"

    quit_running_app
    if [ -e "$dest" ]; then
        info "Moving the existing ${dest} to the Trash..."
        move_to_trash "$dest" || error "Could not move ${dest} to the Trash; move it yourself and run the installer again."
    fi
    run_with_spinner "Installing ${dest}..." ditto "$app" "$dest" || error "Could not install ${dest}."
    # The checksum above vouches for this app; clear quarantine on it alone.
    xattr -dr com.apple.quarantine "$dest" 2>/dev/null || true
    [ -x "$LSREGISTER" ] && "$LSREGISTER" -f "$dest" >/dev/null 2>&1 || true

    INSTALLED_SUMMARY="${INSTALLED_SUMMARY}Desktop: ${dest} — run open -a RustCode"$'\n'
    success "RustCode.app installed to ${dest}. Open it from Launchpad, Spotlight or: open -a RustCode"
}

system_webkit_available() {
    command -v ldconfig >/dev/null 2>&1 || return 1
    # Read the whole stream: grep -q can SIGPIPE ldconfig under pipefail.
    ldconfig -p 2>/dev/null | grep 'libwebkit2gtk-4.1.so.0 ' >/dev/null
}

install_app_linux_system() {
    local name="$1" stage target data missing icon pending link_stage engine_bin
    fetch_verified "$name" || error "Could not download ${name}."
    stage="${TMP_DIR}/system-app"
    mkdir -p "$stage"
    tar -xzf "$VERIFIED_PATH" -C "$stage" || error "Could not extract ${name}."
    if [ -x "$stage/usr/bin/rc" ]; then
        engine_bin="rc"
    elif [ -x "$stage/usr/bin/rustcode" ]; then
        engine_bin="rustcode"
    else
        engine_bin=""
    fi
    [ -n "$engine_bin" ] && [ -x "$stage/usr/bin/rustcode-desktop" ] || error "${name} is missing the app or engine."
    # Check the actual release's dependencies, not just the WebKit SONAME.
    missing="$(ldd "$stage/usr/bin/rustcode-desktop" 2>&1)" || error "Could not inspect app dependencies: ${missing}"
    if printf '%s\n' "$missing" | grep 'not found' >/dev/null; then
        error "System libraries are missing: ${missing}. On Arch: sudo pacman -S webkit2gtk-4.1. Or use --appimage."
    fi
    data="${XDG_DATA_HOME:-${HOME}/.local/share}"
    mkdir -p "$data"
    data="$(cd "$data" && pwd)"
    target="${data}/rustcode/desktop"
    mkdir -p "$target/usr/bin" "$data/applications" "$data/icons/hicolor/128x128/apps"
    pending="$(mktemp -d "$target/.install.XXXXXX")"
    # Rename each executable rather than overwriting a running file or following
    # an old symlink. The updater recognises this usr/bin layout.
    for name in "$engine_bin" rustcode-desktop; do
        install -m 755 "$stage/usr/bin/$name" "$pending/$name"
    done
    for name in "$engine_bin" rustcode-desktop; do
        mv -fT "$pending/$name" "$target/usr/bin/$name"
    done
    rmdir "$pending"
    icon="$(find "$stage/usr/share/icons" -path '*128x128/apps/*.png' 2>/dev/null | head -n 1 || true)"
    [ -z "$icon" ] || cp "$icon" "$data/icons/hicolor/128x128/apps/rustcode.png"
    cat > "$data/applications/rustcode.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=RustCode
Comment=The local coding agent
Exec="${target}/usr/bin/rustcode-desktop" %U
Icon=rustcode
Terminal=false
Categories=Development;
MimeType=x-scheme-handler/rustcode;
DESKTOP
    command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$data/applications" >/dev/null 2>&1 || true
    if [ "$INSTALL_CLI" = 1 ]; then
        select_cli_directory
        link_stage="$(mktemp -d "$INSTALL_DIR/.rustcode-link.XXXXXX")"
        ln -s "$target/usr/bin/$engine_bin" "$link_stage/rc"
        mv -fT "$link_stage/rc" "$TARGET_EXE"
        rmdir "$link_stage"
        CLI_SHARED=1
        success "CLI linked to the app's engine at ${TARGET_EXE}; no separate CLI download needed."
        case ":$PATH:" in
            *":${INSTALL_DIR}:"*) ;;
            *) warn "Add ${INSTALL_DIR} to your PATH to run rc from the terminal." ;;
        esac
    fi
    INSTALLED_SUMMARY="${INSTALLED_SUMMARY}Desktop: ${target}/usr/bin/rustcode-desktop — open RustCode from the menu"$'\n'
    if [ "$CLI_SHARED" = 1 ]; then INSTALLED_SUMMARY="${INSTALLED_SUMMARY}App CLI: ${TARGET_EXE} — run rc --help"$'\n'; fi
    success "RustCode installed to ${target}, using system WebKitGTK and a menu entry."
    if [ -f "$HOME/Applications/RustCode.AppImage" ]; then
        warn "The old AppImage is still at ~/Applications/RustCode.AppImage. Close it and launch RustCode from the menu to use this installation; remove the old AppImage after verifying it works."
        warn "If you installed a background server from the AppImage, reinstall that server from the new app before removing its old engine copy."
    fi
}

install_app_linux() {
    local machine name file
    machine="$TARGET_ARCH"
    if [ "$USE_DEB" = 1 ]; then
        command -v dpkg >/dev/null 2>&1 || error "--deb needs dpkg; drop it to install the AppImage."
        if ! name="$(manifest_asset "^RustCode-[0-9][^ ]*-linux-${machine}\\.deb\$")"; then
            warn "Release ${LATEST_TAG} has no desktop .deb for Linux ${machine}; skipping the app."
            return 0
        fi
        fetch_verified "$name" || error "Could not download ${name}."
        file="$VERIFIED_PATH"
        local sudo=""
        [ "$(id -u)" = 0 ] || sudo="sudo"
        info "Installing ${name} (this asks for your password)..."
        if command -v apt-get >/dev/null 2>&1; then
            $sudo apt-get install -y "$file" || error "Could not install ${name}."
        else
            $sudo dpkg -i "$file" || error "Could not install ${name}; its dependencies may be missing (libwebkit2gtk-4.1)."
        fi
        INSTALLED_SUMMARY="${INSTALLED_SUMMARY}Desktop: system package ${name} — run rustcode-desktop"$'\n'
        success "RustCode installed from ${name}. Start it from your applications menu or with: rustcode-desktop"
        return 0
    fi

    if [ "$LINUX_APP_FORMAT" != appimage ]; then
        if system_webkit_available; then
            if name="$(manifest_asset "^RustCode-[0-9][^ ]*-linux-${machine}\\.tar\\.gz\$")"; then
                install_app_linux_system "$name"
                return 0
            elif [ "$LINUX_APP_FORMAT" = system ]; then
                error "Release ${LATEST_TAG} has no system-WebKitGTK app for Linux ${machine}."
            fi
        elif [ "$LINUX_APP_FORMAT" = system ]; then
            error "WebKitGTK 4.1 is required. On Arch: sudo pacman -S webkit2gtk-4.1. Then rerun this installer, or use --appimage."
        fi
        info "Using AppImage; install system WebKitGTK 4.1 and rerun with --system-webkit for smaller downloads."
    fi

    if ! name="$(manifest_asset "^RustCode-[0-9][^ ]*-linux-${machine}\\.AppImage\$")"; then
        warn "Release ${LATEST_TAG} has no desktop AppImage for Linux ${machine}; skipping the app."
        return 0
    fi
    fetch_verified "$name" || error "Could not download ${name}."
    file="$VERIFIED_PATH"
    chmod +x "$file"

    local apps="${HOME}/Applications"
    local data="${XDG_DATA_HOME:-${HOME}/.local/share}"
    local target="${apps}/RustCode.AppImage"
    mkdir -p "$apps" "${data}/applications" "${data}/icons/hicolor/128x128/apps"
    # Replacing the file is safe while it runs: the running copy stays mounted.
    if ! { cp "$file" "${target}.new" && mv -f "${target}.new" "$target"; }; then
        error "Could not install ${target}."
    fi

    # The icon comes out of the AppImage itself; without it the menu shows a generic one.
    local icon
    if (cd "$TMP_DIR" && "$file" --appimage-extract >/dev/null 2>&1); then
        icon="$(find "${TMP_DIR}/squashfs-root/usr/share/icons" -path '*128x128/apps/*.png' 2>/dev/null | head -n 1)"
        [ -n "$icon" ] || icon="$(find "${TMP_DIR}/squashfs-root" -maxdepth 1 -name '*.png' 2>/dev/null | head -n 1)"
        [ -n "$icon" ] && cp "$icon" "${data}/icons/hicolor/128x128/apps/rustcode.png"
    fi

    cat > "${data}/applications/rustcode.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=RustCode
Comment=The local coding agent
Exec="${target}" %U
Icon=rustcode
Terminal=false
Categories=Development;
DESKTOP
    command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "${data}/applications" >/dev/null 2>&1 || true

    INSTALLED_SUMMARY="${INSTALLED_SUMMARY}Desktop: ${target} — open RustCode from the menu"$'\n'
    success "RustCode installed to ${target}, with a menu entry."
    if ! command -v fusermount >/dev/null 2>&1 && ! command -v fusermount3 >/dev/null 2>&1; then
        warn "AppImages need FUSE (libfuse2) to run; install it, or rerun with --deb."
    fi
}

version_before() {
    case "${1#v}:${2#v}" in *[!0-9A-Za-z.:-]*) return 1 ;; esac
    awk -v left="${1#v}" -v right="${2#v}" 'BEGIN {
        split(left, a, /[.-]/); split(right, b, /[.-]/)
        for (i = 1; i <= 3; i++) {
            if (a[i]+0 < b[i]+0) exit 0
            if (a[i]+0 > b[i]+0) exit 1
        }
        exit !(left ~ /-/ && right !~ /-/)
    }'
}

program_version() {
    "$1" --version 2>/dev/null | sed -nE 's/^[^0-9]*([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?).*/\1/p' | head -n 1
}

installed_program() {
    local found directory
    if [ -n "$BIN_DIR" ] && [ -x "$BIN_DIR/$1" ]; then
        printf '%s\n' "$BIN_DIR/$1"
        return
    fi
    found="$(command -v "$1" 2>/dev/null || true)"
    if [ -n "$found" ]; then printf '%s\n' "$found"; return; fi
    for directory in "$HOME/.local/bin" "$HOME/.rustcode/bin" /usr/local/bin /opt/homebrew/bin; do
        if [ -x "$directory/$1" ]; then printf '%s\n' "$directory/$1"; return; fi
    done
}

is_homebrew() {
    local path="$1" link
    [ -n "$path" ] || return 1
    link="$(readlink "$path" 2>/dev/null || true)"
    case "$path:$link" in *Cellar/*|*/homebrew/*|*/Homebrew/*|*/linuxbrew/*|*/.linuxbrew/*) return 0 ;; esac
    return 1
}

choose_menu() {
    local title="$1" selected="$2" key tail count index width label
    shift 2
    count=$#
    printf '\n%s\n' "$title" >&3
    index=1
    for label in "$@"; do
        printf '  %s. %s\n' "$index" "$label" >&3
        index=$((index + 1))
    done
    width="$(tput cols 2>/dev/null || printf 80)"
    case "$width" in ''|*[!0-9]*) width=80 ;; esac
    width=$((width > 5 ? width - 5 : 1))
    MENU_CHANGED=0
    while :; do
        index=1
        for label in "$@"; do
            if [ "$index" = "$selected" ]; then
                printf '\r\033[K> %.*s' "$width" "$label" >&3
                break
            fi
            index=$((index + 1))
        done
        IFS= read -r -n 1 key <&3 || exit 130
        case "$key" in
            $'\033')
                IFS= read -r -n 1 -t 1 tail <&3 || tail=""
                if [ "$tail" = '[' ] || [ "$tail" = O ]; then
                    IFS= read -r -n 1 -t 1 tail <&3 || tail=""
                    case "$tail" in A) key=k ;; B) key=j ;; esac
                fi
                ;;
        esac
        case "$key" in
            k) selected=$(( (selected + count - 2) % count + 1 )); MENU_CHANGED=1 ;;
            j) selected=$(( selected % count + 1 )); MENU_CHANGED=1 ;;
            [1-9])
                if [ "$key" -le "$count" ]; then selected="$key"; MENU_CHANGED=1; break; fi
                ;;
            ''|$'\r') break ;;
            q|$'\003') printf '\nCancelled; nothing installed.\n' >&3; exit 130 ;;
        esac
    done
    MENU_RESULT="$selected"
    index=1
    for label in "$@"; do
        [ "$index" != "$selected" ] || break
        index=$((index + 1))
    done
    printf '\r\033[KSelected: %s\n' "$label" >&3
}

choose_installation() {
    local rc_path harness_path rc_version harness_version app_path app_version legacy=0
    local app_installed=0 harness_installed=0 can_upgrade=0 action=Install default=1
    local actions=(unused) action_count=0 item unit program product_default=1 interactive=0 release_version
    local rc_status="not installed" app_status="not installed" harness_status="not installed"
    rc_path="$(installed_program rc)"
    harness_path="$(installed_program rustcode)"
    if [ "$SKIP_PROMPTS" = 0 ] && [ -z "${CI+x}" ] && [ "${TERM:-dumb}" != dumb ]; then
        if { exec 3<>/dev/tty; } 2>/dev/null; then
            TTY_OPEN=1
            TTY_STATE="$(stty -g <&3 2>/dev/null || true)"
            [ -z "$TTY_STATE" ] || interactive=1
        fi
    fi
    if [ "$interactive" = 1 ]; then
        release_version="${VERSION:-${LATEST_TAG#v}}"
        if [ -n "$ARTIFACTS" ] && [ -z "$VERSION" ] && [ "$HAVE_MANIFEST" = 1 ]; then
            item="$(manifest_asset '^RustCode-[0-9][^ ]*-.*\.(tar\.gz|AppImage|app\.zip)$' || true)"
            if [ -z "$item" ]; then item="$(awk '{print $2}' "$MANIFEST_PATH" | sed -n '/^RustCode-/p' | head -n 1)"; fi
            if [ -n "$item" ]; then release_version="$(printf '%s' "$item" | sed -E 's/^RustCode-(.*)-(linux|macos)-.*/\1/')"; fi
        fi
        rc_version="" harness_version="" app_version="" app_path=""
        [ -z "$rc_path" ] || rc_version="$(program_version "$rc_path" || true)"
        [ -z "$harness_path" ] || harness_version="$(program_version "$harness_path" || true)"
        if [ -n "$harness_version" ] && version_before "$harness_version" 1.45.0; then legacy=1; fi
        case "$TARGET_OS" in
            linux)
                for unit in "$(systemd_unit_dir)"/rustcode-server*.service; do
                    [ -f "$unit" ] || continue
                    program="$(unit_program "$unit" || true)"
                    if legacy_service_program "$program" "$rc_path"; then legacy=1; fi
                done
                for item in "${XDG_DATA_HOME:-$HOME/.local/share}/rustcode/desktop/usr/bin/rustcode-desktop" "$HOME/Applications/RustCode.AppImage" /usr/bin/rustcode-desktop; do
                    if [ -e "$item" ]; then app_path="$item"; break; fi
                done
                if [ -n "$app_path" ]; then
                    if [ "$app_path" = "$HOME/Applications/RustCode.AppImage" ]; then
                        local version_stage="${TMP_DIR}/installed-app-version"
                        mkdir -p "$version_stage"
                        for program in rc rustcode; do
                            if (cd "$version_stage" && "$app_path" --appimage-extract "usr/bin/$program" >/dev/null 2>&1); then
                                if [ -x "$version_stage/squashfs-root/usr/bin/$program" ]; then
                                    app_version="$(program_version "$version_stage/squashfs-root/usr/bin/$program" || true)"
                                    [ -z "$app_version" ] || break
                                fi
                            fi
                        done
                    else
                        for program in "$(dirname "$app_path")/rc" "$(dirname "$app_path")/rustcode"; do
                            [ -x "$program" ] || continue
                            app_version="$(program_version "$program" || true)"
                            [ -z "$app_version" ] || break
                        done
                    fi
                    if [ -z "$app_version" ] && [ "$app_path" = /usr/bin/rustcode-desktop ] && command -v dpkg-query >/dev/null 2>&1; then
                        app_version="$(dpkg-query -W -f='${Version}' rustcode 2>/dev/null | sed -E 's/^[0-9]+://; s/-[0-9]+$//' || true)"
                    fi
                fi
                ;;
            macos)
                for item in /Applications/RustCode.app "$HOME/Applications/RustCode.app"; do
                    if [ -d "$item" ]; then app_path="$item"; break; fi
                done
                if [ -n "$app_path" ]; then
                    app_version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app_path/Contents/Info.plist" 2>/dev/null || true)"
                fi
                for item in "$HOME"/Library/LaunchAgents/no.rustcode.server*.plist; do
                    if [ -f "$item" ] && grep -q '/rustcode</string>' "$item"; then legacy=1; fi
                done
                ;;
        esac
        [ -z "$rc_path$app_path" ] || app_installed=1
        if [ -n "$harness_path" ] && { [ -z "$harness_version" ] || ! version_before "$harness_version" 1.45.0; }; then harness_installed=1; fi
        printf '\nRustCode on this machine (release %s)\n' "$release_version" >&3
        [ -z "$rc_path" ] || rc_status="${rc_version:-version unknown}"
        [ -z "$app_path" ] || app_status="${app_version:-version unknown}"
        [ -z "$harness_path" ] || harness_status="${harness_version:-version unknown}"
        printf '  App CLI rc: %s %s\n' "$rc_status" "$rc_path" >&3
        printf '  Desktop: %s %s\n' "$app_status" "$app_path" >&3
        printf '  Harness rustcode: %s %s\n' "$harness_status" "$harness_path" >&3
        if is_homebrew "$rc_path"; then printf '  Homebrew app CLI: brew upgrade lhagfoss/tap/rustcode\n' >&3; fi
        if is_homebrew "$harness_path"; then
            if [ "$legacy" = 1 ]; then
                printf '  Homebrew legacy CLI: brew upgrade lhagfoss/tap/rustcode; then rc server repair\n' >&3
            else
                printf '  Homebrew harness: brew upgrade lhagfoss/tap/rustcode-cli\n' >&3
            fi
        fi
        [ "$legacy" = 0 ] || printf '  Legacy app CLI/service detected; migrate it to rc.\n' >&3
        printf 'Use arrows or j/k, Enter; numbers select; q cancels.\n' >&3
        stty -echo -icanon min 1 time 0 <&3
        printf '\033[?25l' >&3
        for item in "$rc_version" "$app_version"; do
            if [ -n "$item" ] && version_before "$item" "$release_version"; then can_upgrade=1; fi
        done
        if [ "$harness_installed" = 1 ] && [ -n "$harness_version" ] && version_before "$harness_version" "$release_version"; then can_upgrade=1; fi
        if [ -z "$rc_path" ] || [ -z "$app_path" ] || [ "$harness_installed" = 0 ]; then actions[$action_count]=Install; action_count=$((action_count + 1)); fi
        if [ "$can_upgrade" = 1 ]; then actions[$action_count]=Upgrade; action_count=$((action_count + 1)); default=$action_count; fi
        if [ "$legacy" = 1 ]; then actions[$action_count]=Migrate; action_count=$((action_count + 1)); default=$action_count; fi
        if [ "$ACTION_SELECTED" = 0 ]; then
            if [ "$action_count" = 0 ]; then info "All products are up to date."; exit 0; fi
            choose_menu 'What would you like to do?' "$default" "${actions[@]}"
            action="${actions[$((MENU_RESULT - 1))]}"
        fi
        if [ "$PRODUCT_SELECTED" = 0 ]; then
            if [ "$action" = Upgrade ]; then
                if [ "$harness_installed" = 1 ]; then
                    if [ "$app_installed" = 1 ]; then product_default=3; else product_default=2; fi
                fi
                printf 'Upgrade defaults to installed components; select a number to add components.\n' >&3
            fi
            choose_menu 'Which product?' "$product_default" \
                'RustCode app (desktop app + rc, its CLI)' \
                'RustCode harness (rustcode, the standalone terminal agent)' 'Both'
            INSTALL_APP=0 INSTALL_CLI=0 INSTALL_HARNESS=0
            case "$MENU_RESULT" in 1) INSTALL_APP=1 INSTALL_CLI=1 ;; 2) INSTALL_HARNESS=1 ;; 3) INSTALL_APP=1 INSTALL_CLI=1 INSTALL_HARNESS=1 ;; esac
            if [ "$MENU_CHANGED" = 0 ] && { [ "$action" = Upgrade ] || [ "$action" = Migrate ]; }; then
                [ -n "$app_path" ] || INSTALL_APP=0
                if [ "$action" = Upgrade ]; then
                    [ -n "$rc_path" ] || INSTALL_CLI=0
                    [ "$harness_installed" = 1 ] || INSTALL_HARNESS=0
                fi
            fi
        fi
        if [ "$action" != Install ] && [ -z "$BIN_DIR" ]; then
            if [ "$INSTALL_CLI" = 1 ] && [ -n "$rc_path" ] && ! is_homebrew "$rc_path"; then
                BIN_DIR="$(dirname "$rc_path")"
            elif [ "$INSTALL_HARNESS" = 1 ] && [ -n "$harness_path" ] && ! is_homebrew "$harness_path"; then
                BIN_DIR="$(dirname "$harness_path")"
            elif [ "$action" = Migrate ] && [ -n "$harness_path" ] && ! is_homebrew "$harness_path"; then
                BIN_DIR="$(dirname "$harness_path")"
            fi
        fi
        restore_terminal
        TTY_OPEN=0
        exec 3>&-
    fi
    if [ "$INSTALL_CLI" = 1 ] && is_homebrew "$rc_path"; then
        info 'App CLI is managed by Homebrew. Run: brew upgrade lhagfoss/tap/rustcode'
        INSTALL_CLI=0
    fi
    if [ "$INSTALL_CLI" = 1 ] && [ "$legacy" = 1 ] && is_homebrew "$harness_path"; then
        info 'Legacy app CLI is managed by Homebrew. Run: brew upgrade lhagfoss/tap/rustcode; then rc server repair'
        INSTALL_CLI=0
    fi
    if [ "$INSTALL_HARNESS" = 1 ] && is_homebrew "$harness_path"; then
        info 'Harness is managed by Homebrew. Run: brew upgrade lhagfoss/tap/rustcode-cli'
        INSTALL_HARNESS=0
    fi
    if [ "$INSTALL_HARNESS" = 1 ] && [ -n "$VERSION" ] && version_before "$VERSION" 1.45.0; then
        error 'Releases before 1.45.0 have no standalone harness asset; choose a newer release.'
    fi
}

choose_installation

# Linux's system-WebKitGTK app provides the CLI too. Install it first so we
# avoid downloading another engine. macOS retains its existing install order.
if [ "$INSTALL_APP" = 1 ] && [ "$TARGET_OS" = linux ]; then
    install_app_linux
fi
if [ "$INSTALL_CLI" = 1 ] && [ "$CLI_SHARED" = 0 ]; then
    install_cli
fi
if [ "$INSTALL_CLI" = 1 ]; then
    migrate_server_service "${TARGET_EXE:-}"
fi
if [ "$INSTALL_HARNESS" = 1 ]; then
    install_harness
fi

if [ "$INSTALL_APP" = 1 ]; then
    if [ "$TARGET_OS" = "macos" ]; then
        install_app_macos
    fi
fi

if [ -n "$INSTALLED_SUMMARY" ]; then
    success "Installation complete"
    printf '%s' "$INSTALLED_SUMMARY"
fi
