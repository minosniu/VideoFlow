#!/bin/sh
# VideoFlow (vf) one-line installer for macOS and Linux.
# Usage:
#   curl -fsSL https://github.com/minosniu/VideoFlow/releases/latest/download/install.sh | sh
#   curl -fsSL https://github.com/minosniu/VideoFlow/releases/latest/download/install.sh | sh -s -- --version v0.5.27
#   curl -fsSL https://github.com/minosniu/VideoFlow/releases/latest/download/install.sh | sh -s -- --uninstall

set -eu

VF_REPO="${VF_REPO:-minosniu/VideoFlow}"
VF_VERSION="${VF_VERSION:-latest}"
VF_INSTALL_DIR="${VF_INSTALL_DIR:-$HOME/.videoflow}"
VF_BIN_DIR="${VF_BIN_DIR:-$HOME/.local/bin}"
VF_GITHUB_BASE="${VF_GITHUB_BASE:-https://github.com}"
VF_NODE_DIST_BASE="${VF_NODE_DIST_BASE:-https://nodejs.org/dist}"
VF_NODE_VERSION="${VF_NODE_VERSION:-22.14.0}"
VF_NO_MODIFY_PATH="${VF_NO_MODIFY_PATH:-0}"
VF_FORCE_PORTABLE_NODE="${VF_FORCE_PORTABLE_NODE:-0}"
MIN_NODE_VERSION="22.13.0"
MIN_GIT_VERSION="2.40.0"

ACTION="install"

info() {
  printf '[videoflow] %s\n' "$*"
}

warn() {
  printf '[videoflow] WARNING: %s\n' "$*" >&2
}

err() {
  printf '[videoflow] ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
VideoFlow (vf) installer for macOS and Linux

Usage:
  install.sh [options]

Options:
  -v, --version <ver>     Install a specific version (e.g. v0.5.27 or 0.5.27; default: latest)
  --install-dir <dir>     Installation root (default: ~/.videoflow)
  --bin-dir <dir>         Directory for the vf executable (default: ~/.local/bin)
  --no-modify-path        Do not modify shell profile files
  --uninstall             Remove VideoFlow installation and vf wrapper
  -h, --help              Show this help message

Environment variables:
  VF_VERSION              Same as --version
  VF_INSTALL_DIR          Same as --install-dir
  VF_BIN_DIR              Same as --bin-dir
  VF_NO_MODIFY_PATH       Set to 1 to skip PATH modification
  VF_NODE_DIST_BASE       Override Node.js download mirror (default: https://nodejs.org/dist)
  VF_NODE_VERSION         Portable Node.js version if auto-provisioned (default: 22.14.0)
EOF
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      -v|--version)
        [ $# -ge 2 ] || err "Missing value for $1"
        VF_VERSION="$2"
        shift 2
        ;;
      --install-dir)
        [ $# -ge 2 ] || err "Missing value for $1"
        VF_INSTALL_DIR="$2"
        shift 2
        ;;
      --bin-dir)
        [ $# -ge 2 ] || err "Missing value for $1"
        VF_BIN_DIR="$2"
        shift 2
        ;;
      --no-modify-path)
        VF_NO_MODIFY_PATH="1"
        shift
        ;;
      --uninstall)
        ACTION="uninstall"
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        err "Unknown option: $1 (use --help for usage)"
        ;;
    esac
  done
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || err "Required command not found: $1"
}

# Compare dotted semver (major.minor.patch): returns 0 if $1 >= $2
version_ge() {
  v1="$(printf '%s' "$1" | sed 's/^v//; s/[^0-9.].*$//')"
  v2="$(printf '%s' "$2" | sed 's/^v//; s/[^0-9.].*$//')"
  [ -n "$v1" ] && [ -n "$v2" ] || return 1

  v1_maj="$(printf '%s' "$v1" | cut -d. -f1)"
  v1_min="$(printf '%s' "$v1" | cut -d. -f2)"
  v1_pat="$(printf '%s' "$v1" | cut -d. -f3)"
  v2_maj="$(printf '%s' "$v2" | cut -d. -f1)"
  v2_min="$(printf '%s' "$v2" | cut -d. -f2)"
  v2_pat="$(printf '%s' "$v2" | cut -d. -f3)"

  v1_maj="${v1_maj:-0}"; v1_min="${v1_min:-0}"; v1_pat="${v1_pat:-0}"
  v2_maj="${v2_maj:-0}"; v2_min="${v2_min:-0}"; v2_pat="${v2_pat:-0}"

  if [ "$v1_maj" -gt "$v2_maj" ]; then return 0; fi
  if [ "$v1_maj" -lt "$v2_maj" ]; then return 1; fi
  if [ "$v1_min" -gt "$v2_min" ]; then return 0; fi
  if [ "$v1_min" -lt "$v2_min" ]; then return 1; fi
  [ "$v1_pat" -ge "$v2_pat" ]
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    err "Neither sha256sum nor shasum is available to verify downloads."
  fi
}

verify_checksum() {
  file_path="$1"
  checksums_file="$2"
  file_name="$3"

  expected="$(awk -v name="$file_name" '
    {
      f = $2
      sub(/^\*/, "", f)
      if (f == name) { print $1; exit }
    }
  ' "$checksums_file")"

  [ -n "$expected" ] || err "Checksum entry for $file_name not found in $checksums_file"
  actual="$(sha256_file "$file_path")"
  if [ "$actual" != "$expected" ]; then
    err "SHA256 mismatch for $file_name (expected $expected, got $actual)"
  fi
}

detect_platform() {
  uname_s="$(uname -s)"
  uname_m="$(uname -m)"

  case "$uname_s" in
    Darwin) PLATFORM_OS="darwin" ;;
    Linux)  PLATFORM_OS="linux" ;;
    *)      err "Unsupported OS: $uname_s (use install.ps1 on Windows)" ;;
  esac

  case "$uname_m" in
    x86_64|amd64)  PLATFORM_ARCH="x64" ;;
    arm64|aarch64) PLATFORM_ARCH="arm64" ;;
    *)             err "Unsupported CPU architecture: $uname_m" ;;
  esac
}

resolve_version() {
  if [ "$VF_VERSION" = "latest" ]; then
    info "Resolving latest VideoFlow release..."
    effective_url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$VF_GITHUB_BASE/$VF_REPO/releases/latest")" || \
      err "Failed to resolve latest release from $VF_GITHUB_BASE/$VF_REPO/releases/latest"
    case "$effective_url" in
      */tag/*)
        VF_TAG="${effective_url##*/tag/}"
        ;;
      *)
        err "Could not determine latest release tag from URL: $effective_url"
        ;;
    esac
  else
    case "$VF_VERSION" in
      v*) VF_TAG="$VF_VERSION" ;;
      *)  VF_TAG="v$VF_VERSION" ;;
    esac
  fi

  VF_VER="${VF_TAG#v}"
  case "$VF_VER" in
    [0-9]*.[0-9]*.[0-9]*) ;;
    *) err "Invalid version format: $VF_TAG" ;;
  esac
}

ensure_node() {
  portable_node="$VF_INSTALL_DIR/runtime/current/bin/node"

  if [ "$VF_FORCE_PORTABLE_NODE" != "1" ]; then
    if command -v node >/dev/null 2>&1; then
      sys_node_ver="$(node --version 2>/dev/null || true)"
      if version_ge "$sys_node_ver" "$MIN_NODE_VERSION"; then
        info "Using system Node.js $sys_node_ver"
        return 0
      fi
      info "System Node.js ($sys_node_ver) is older than required v$MIN_NODE_VERSION."
    fi

    if [ -x "$portable_node" ]; then
      port_node_ver="$("$portable_node" --version 2>/dev/null || true)"
      if version_ge "$port_node_ver" "$MIN_NODE_VERSION"; then
        info "Using existing portable Node.js $port_node_ver"
        return 0
      fi
    fi
  fi

  detect_platform
  node_tarball="node-v${VF_NODE_VERSION}-${PLATFORM_OS}-${PLATFORM_ARCH}.tar.gz"
  node_base_url="$VF_NODE_DIST_BASE/v${VF_NODE_VERSION}"
  node_dir="$VF_INSTALL_DIR/runtime/v${VF_NODE_VERSION}"

  info "Downloading portable Node.js v${VF_NODE_VERSION} (${PLATFORM_OS}-${PLATFORM_ARCH})..."
  curl -fsSL "$node_base_url/SHASUMS256.txt" -o "$TMP_DIR/NODE_SHASUMS256.txt" || \
    err "Failed to download Node.js checksums from $node_base_url/SHASUMS256.txt"
  curl -fsSL "$node_base_url/$node_tarball" -o "$TMP_DIR/$node_tarball" || \
    err "Failed to download Node.js from $node_base_url/$node_tarball"

  verify_checksum "$TMP_DIR/$node_tarball" "$TMP_DIR/NODE_SHASUMS256.txt" "$node_tarball"

  mkdir -p "$TMP_DIR/node-extract"
  tar -xzf "$TMP_DIR/$node_tarball" --strip-components=1 -C "$TMP_DIR/node-extract"
  [ -x "$TMP_DIR/node-extract/bin/node" ] || err "Extracted Node.js archive is missing bin/node"

  mkdir -p "$VF_INSTALL_DIR/runtime"
  rm -rf "$node_dir"
  mv "$TMP_DIR/node-extract" "$node_dir"
  ln -sfn "$node_dir" "$VF_INSTALL_DIR/runtime/current"

  installed_node_ver="$("$VF_INSTALL_DIR/runtime/current/bin/node" --version 2>/dev/null || true)"
  version_ge "$installed_node_ver" "$MIN_NODE_VERSION" || \
    err "Provisioned portable Node.js ($installed_node_ver) does not meet >= v$MIN_NODE_VERSION"
  info "Provisioned portable Node.js $installed_node_ver at $VF_INSTALL_DIR/runtime/current"
}

install_videoflow() {
  tgz_name="videoflow-${VF_VER}.tgz"
  release_base="$VF_GITHUB_BASE/$VF_REPO/releases/download/$VF_TAG"

  info "Downloading VideoFlow $VF_TAG..."
  curl -fsSL "$release_base/SHA256SUMS" -o "$TMP_DIR/SHA256SUMS" || \
    err "Failed to download SHA256SUMS from $release_base/SHA256SUMS"
  curl -fsSL "$release_base/$tgz_name" -o "$TMP_DIR/$tgz_name" || \
    err "Failed to download $tgz_name from $release_base/$tgz_name"

  verify_checksum "$TMP_DIR/$tgz_name" "$TMP_DIR/SHA256SUMS" "$tgz_name"

  mkdir -p "$TMP_DIR/vf-extract"
  tar -xzf "$TMP_DIR/$tgz_name" --strip-components=1 -C "$TMP_DIR/vf-extract"

  [ -f "$TMP_DIR/vf-extract/dist/cli.js" ] || err "Archive missing dist/cli.js"
  [ -f "$TMP_DIR/vf-extract/package.json" ] || err "Archive missing package.json"

  mkdir -p "$VF_INSTALL_DIR/versions"
  version_dir="$VF_INSTALL_DIR/versions/$VF_VER"
  rm -rf "$version_dir"
  mv "$TMP_DIR/vf-extract" "$version_dir"
  ln -sfn "$version_dir" "$VF_INSTALL_DIR/current"

  mkdir -p "$VF_BIN_DIR"
  wrapper_tmp="$TMP_DIR/vf.wrapper"
  cat > "$wrapper_tmp" <<EOF
#!/bin/sh
set -eu
VF_HOME="\${VF_INSTALL_DIR:-$VF_INSTALL_DIR}"
PORTABLE_NODE="\$VF_HOME/runtime/current/bin/node"
if [ -x "\$PORTABLE_NODE" ]; then
  NODE_BIN="\$PORTABLE_NODE"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="\$(command -v node)"
else
  printf 'Error: Node.js >= $MIN_NODE_VERSION is required to run vf. Re-run the installer to provision Node automatically.\n' >&2
  exit 1
fi
exec "\$NODE_BIN" "\$VF_HOME/current/dist/cli.js" "\$@"
EOF
  chmod 755 "$wrapper_tmp"
  mv "$wrapper_tmp" "$VF_BIN_DIR/vf"
}

check_git_prereqs() {
  if ! command -v git >/dev/null 2>&1; then
    warn "git is not installed. VideoFlow requires Git >= $MIN_GIT_VERSION and Git LFS."
    print_git_install_hint
    return 0
  fi

  git_ver="$(git --version 2>/dev/null | awk '{print $3}')"
  if ! version_ge "$git_ver" "$MIN_GIT_VERSION"; then
    warn "Detected Git $git_ver, but VideoFlow requires Git >= $MIN_GIT_VERSION."
    print_git_install_hint
  fi

  if ! git lfs version >/dev/null 2>&1; then
    warn "git-lfs is not installed. VideoFlow requires Git LFS."
    print_git_install_hint
  fi
}

print_git_install_hint() {
  case "$(uname -s)" in
    Darwin) warn "Install on macOS: brew install git git-lfs && git lfs install" ;;
    Linux)  warn "Install on Debian/Ubuntu: sudo apt-get update && sudo apt-get install -y git git-lfs && git lfs install" ;;
  esac
}

configure_path() {
  case ":${PATH:-}:" in
    *":$VF_BIN_DIR:"*)
      return 0
      ;;
  esac

  if [ "$VF_NO_MODIFY_PATH" = "1" ]; then
    info "Add $VF_BIN_DIR to your PATH to run 'vf' directly:"
    info "  export PATH=\"$VF_BIN_DIR:\$PATH\""
    return 0
  fi

  shell_name="$(basename "${SHELL:-sh}")"
  profile_file=""
  path_line="export PATH=\"$VF_BIN_DIR:\$PATH\""

  case "$shell_name" in
    zsh)
      profile_file="$HOME/.zshrc"
      ;;
    bash)
      if [ "$(uname -s)" = "Darwin" ] && [ ! -f "$HOME/.bashrc" ]; then
        profile_file="$HOME/.bash_profile"
      else
        profile_file="$HOME/.bashrc"
      fi
      ;;
    fish)
      profile_file="$HOME/.config/fish/config.fish"
      path_line="fish_add_path \"$VF_BIN_DIR\""
      mkdir -p "$(dirname "$profile_file")"
      ;;
    *)
      profile_file="$HOME/.profile"
      ;;
  esac

  if [ -n "$profile_file" ]; then
    if [ ! -f "$profile_file" ] || ! grep -F "$VF_BIN_DIR" "$profile_file" >/dev/null 2>&1; then
      printf '\n# VideoFlow\n%s\n' "$path_line" >> "$profile_file"
      info "Added $VF_BIN_DIR to $profile_file"
    fi
    info "Restart your shell or run: $path_line"
  fi
}

do_uninstall() {
  removed=0
  if [ -e "$VF_BIN_DIR/vf" ] || [ -L "$VF_BIN_DIR/vf" ]; then
    rm -f "$VF_BIN_DIR/vf"
    info "Removed $VF_BIN_DIR/vf"
    removed=1
  fi
  if [ -d "$VF_INSTALL_DIR" ]; then
    rm -rf "$VF_INSTALL_DIR"
    info "Removed $VF_INSTALL_DIR"
    removed=1
  fi
  if [ "$removed" = "0" ]; then
    info "VideoFlow is not installed in $VF_INSTALL_DIR or $VF_BIN_DIR/vf."
  else
    info "VideoFlow uninstalled."
  fi
}

main() {
  parse_args "$@"

  if [ "$ACTION" = "uninstall" ]; then
    do_uninstall
    exit 0
  fi

  need_cmd curl
  need_cmd tar

  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

  resolve_version
  ensure_node
  install_videoflow
  check_git_prereqs
  configure_path

  installed_ver="$("$VF_BIN_DIR/vf" --version)" || err "Installation verification failed: $VF_BIN_DIR/vf --version"
  info "Successfully installed VideoFlow v${installed_ver}!"
  info "Run 'vf --help' to get started."
}

main "$@"
