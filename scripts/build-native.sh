#!/bin/bash
set -euo pipefail
bridge_package="$(cd -- "$(dirname -- "$0")/.." && pwd)"
bridge_build="$(mktemp -d "${TMPDIR:-/tmp}/cursor-bridge-build.XXXXXX")"
trap 'rm -rf -- "$bridge_build"' EXIT

PLATFORM="$(uname -s)"
ARCH="$(uname -m)"

if [ "$PLATFORM" = Darwin ]; then
  if [ "$ARCH" != arm64 ] && [ "$ARCH" != x86_64 ]; then
    echo "Unsupported macOS architecture: $ARCH" >&2
    exit 1
  fi
elif [ "$PLATFORM" = Linux ]; then
  if [ "$ARCH" != x86_64 ] && [ "$ARCH" != aarch64 ]; then
    echo "Unsupported Linux architecture: $ARCH" >&2
    exit 1
  fi
else
  echo "Unsupported platform: $PLATFORM" >&2
  exit 1
fi

BYOK_REPO="${CURSOR_BYOK_REPO:-https://github.com/leookun/cursor-byok.git}"
git clone --branch v1.0.1 --depth 1 "$BYOK_REPO" "$bridge_build/source"
[ "$(git -C "$bridge_build/source" rev-parse HEAD)" = 2068ab20513288e6a0289d33febe872a30608610 ]
git -C "$bridge_build/source" apply "$bridge_package/source.patch"
echo "==> Running Cargo unit tests for patched engine..."
cargo test --manifest-path "$bridge_build/source/Cargo.toml" -p cursor-server --lib --bins
TARGET_FLAG=""
TARGET_DIR="release"
if [ -n "${CARGO_BUILD_TARGET:-}" ]; then
  TARGET_FLAG="--target $CARGO_BUILD_TARGET"
  TARGET_DIR="$CARGO_BUILD_TARGET/release"
fi
# shellcheck disable=SC2086
CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}" cargo build --manifest-path "$bridge_build/source/Cargo.toml" --release --locked $TARGET_FLAG -p cursor-server --bin cursor-magpie-bridge
mkdir -p "$bridge_package/bin"
BIN_NAME="grok-build-magpie-bridge"
# The Rust crate still produces `cursor-magpie-bridge`; only the installed file
# name follows the package, so the patch and the engine digest stay unchanged.
cp "$bridge_build/source/target/$TARGET_DIR/cursor-magpie-bridge" "$bridge_package/bin/${BIN_NAME}.new"
chmod 755 "$bridge_package/bin/${BIN_NAME}.new"
if [ "$PLATFORM" = Darwin ]; then
  if command -v strip >/dev/null 2>&1; then
    echo "Stripping local symbols on macOS..."
    strip -x "$bridge_package/bin/${BIN_NAME}.new" || true
  fi
  if command -v codesign >/dev/null 2>&1; then
    echo "Applying ad-hoc codesign on macOS..."
    codesign --force --sign - "$bridge_package/bin/${BIN_NAME}.new" || true
  fi
elif command -v strip >/dev/null 2>&1; then
  echo "Stripping binary symbols to optimize binary size..."
  strip "$bridge_package/bin/${BIN_NAME}.new" || true
fi
mv "$bridge_package/bin/${BIN_NAME}.new" "$bridge_package/bin/${BIN_NAME}"
python3 - "$bridge_package" <<'PY'
import hashlib,json,os,pathlib,subprocess,sys,platform
p=pathlib.Path(sys.argv[1])
v=json.loads((p/'package.json').read_text())['version']
b=p/'bin/grok-build-magpie-bridge'
existing=json.loads((p/'integrity.json').read_text()) if (p/'integrity.json').exists() else {}
engine_ver=subprocess.check_output([str(b),'--version'],text=True).strip()
pinned_ver=existing.get('engine_version','0.3.0')
assert engine_ver==pinned_ver, f"Expected engine version {pinned_ver}, got {engine_ver}"
arch_map={'x86_64':'x64','aarch64':'arm64','AMD64':'x64','arm64':'arm64'}
target=os.environ.get('CARGO_BUILD_TARGET','')
raw_arch=target.split('-')[0] if target else platform.machine()
arch=arch_map.get(raw_arch,raw_arch)
os_name=platform.system().lower()
key=f'engine_{os_name}_{arch}'
digest=hashlib.sha256(b.read_bytes()).hexdigest()
existing.update({'version':v,'engine_version':engine_ver,key:digest,'engine':digest})
(p/'integrity.json').write_text(json.dumps(existing,indent=2)+'\n')
PY
