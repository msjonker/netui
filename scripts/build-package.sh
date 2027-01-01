#!/usr/bin/env bash
# Build the netui OpenWrt package in the official SDK container. Same steps
# locally and in CI (.github/workflows/release.yml).
#
#   npm run build
#   scripts/build-package.sh x86-64-25.12.6 0.8.2  # -> out/…/netui-0.8.2-r1.apk
#   scripts/build-package.sh x86-64-24.10.8 0.8.2  # -> out/…/netui_0.8.2-r1_all.ipk
#
# netui is PKGARCH:=all, so one SDK per package format covers every target.
# The SDK release only decides the format: 25.x builds .apk, 24.10 builds .ipk.
# The images of fixed releases (x86-64-25.12.6) have their SDK inside; those of
# a branch (x86-64-openwrt-25.12) first download 260-285 MB from OpenWrt, which
# takes an hour when the day's archive has not reached its mirrors yet.
set -euo pipefail

sdk="${1:?usage: build-package.sh <sdk-image-tag> [version]}"
version="${2:-0.8.2}"
root="$(cd "$(dirname "$0")/.." && pwd)"

if [[ ! -f "$root/dist/index.html" ]]; then
  echo "build-package.sh: dist/ is missing. Run 'npm run build' first." >&2
  exit 1
fi

out="$root/out/$sdk"
rm -rf "$out"
mkdir -p "$out"
# The SDK runs as its own user (uid 1000); let it write here whatever our uid is.
chmod a+rwx "$out"

# The files get the commit's date, not the SDK's: a fixed release's SDK is months
# old, and uhttpd names no lifetime for a page, so a browser would keep the
# previous netui for days after an update (a tenth of the page's age).
epoch="$(git -C "$root" log -1 --format=%ct 2>/dev/null || date +%s)"

# A branch's images default to mirror-03, which is slow from GitHub's runners (~10 min
# vs seconds). setup.sh still checks the GPG-signed sha256sums whatever the host.
docker run --rm \
  -v "$root:/src:ro" \
  -v "$out:/out" \
  -e NETUI_VERSION="$version" \
  -e NETUI_EPOCH="$epoch" \
  -e UPSTREAM_URL="${UPSTREAM_URL:-https://downloads.openwrt.org}" \
  "ghcr.io/openwrt/sdk:$sdk" \
  bash -euo pipefail -c '
    [ -f rules.mk ] || PATH="/src/scripts/sdk:$PATH" ./setup.sh 2>&1 | grep -E "^(https?:|sdk-|wget: |gpg: (Good|BAD))|OK$|FAILED" || true
    [ -f rules.mk ] || { echo "SDK setup failed" >&2; exit 1; }
    ln -s /src/openwrt package/netui
    make defconfig >/dev/null
    make package/netui/compile NETUI_DIST=/src/dist NETUI_VERSION="$NETUI_VERSION" \
      PKG_SOURCE_DATE_EPOCH="$NETUI_EPOCH" V=s >/tmp/build.log 2>&1 \
      || { grep -iE "error|No such|missing|cannot" /tmp/build.log | tail -n 25; exit 1; }
    find bin -name "netui*.apk" -o -name "netui*.ipk" | xargs -r cp -t /out
  '

ls -l "$out"
