#!/usr/bin/env bash
# Installs oasdiff (https://github.com/oasdiff/oasdiff), the OpenAPI breaking-change checker
# used by `pnpm check:contracts`, into .tools/bin/ at the repository root.
#
# The version is pinned and every archive is verified against a pinned SHA256 before it is
# unpacked. Running it again does nothing if the pinned version is already installed.
#
# To update: change OASDIFF_VERSION and copy the matching lines from the release's
# checksums.txt (https://github.com/oasdiff/oasdiff/releases/download/v<version>/checksums.txt)
# into the SHA256 values below. Pick a release at least 3 days old, like every other dependency.
set -euo pipefail

OASDIFF_VERSION="1.46.0"
SHA256_DARWIN_ALL="a3e21a4d715f4b53ab2cef7cc5c8ec3da5916eefb60c318bf34a829ec0ab05ec"
SHA256_LINUX_AMD64="f426537c8798109d096d2b72e63b02bfcc1de03f3b732c215032b872f76b39c9"
SHA256_LINUX_ARM64="10b4eaab5e1f43021a9963b9087710b0603c430cb14b24c5897568cffce275a9"

# The repository it runs in: the nearest folder, from the current one up, with both
# pnpm-workspace.yaml and nx.json (like findRepoRoot in @launchway/config).
repo_root="$PWD"
until [ -f "${repo_root}/pnpm-workspace.yaml" ] && [ -f "${repo_root}/nx.json" ]; do
  if [ "$repo_root" = "/" ]; then
    echo "install-oasdiff: ${PWD} is not inside a Launchway repository (no pnpm-workspace.yaml and nx.json above it). Run it from the repository." >&2
    exit 1
  fi
  repo_root="$(dirname "$repo_root")"
done
bin_dir="${repo_root}/.tools/bin"
target="${bin_dir}/oasdiff"

if [ -x "$target" ] && [ "$("$target" --version 2>/dev/null)" = "oasdiff version ${OASDIFF_VERSION}" ]; then
  exit 0
fi

os="$(uname -s)"
arch="$(uname -m)"
case "${os}/${arch}" in
  Darwin/*) platform="darwin_all"; expected="$SHA256_DARWIN_ALL" ;; # one universal binary
  Linux/x86_64 | Linux/amd64) platform="linux_amd64"; expected="$SHA256_LINUX_AMD64" ;;
  Linux/aarch64 | Linux/arm64) platform="linux_arm64"; expected="$SHA256_LINUX_ARM64" ;;
  *)
    echo "install-oasdiff: no pinned oasdiff build for ${os}/${arch}." >&2
    echo "Add its SHA256 from the release's checksums.txt to packages/repo-checks/scripts/install-oasdiff.sh." >&2
    exit 1
    ;;
esac

archive="oasdiff_${OASDIFF_VERSION}_${platform}.tar.gz"
url="https://github.com/oasdiff/oasdiff/releases/download/v${OASDIFF_VERSION}/${archive}"

work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT

echo "install-oasdiff: downloading oasdiff ${OASDIFF_VERSION} (${platform})"
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
  --output "${work_dir}/${archive}" "$url"

if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "${work_dir}/${archive}" | cut -d ' ' -f 1)"
else
  actual="$(shasum -a 256 "${work_dir}/${archive}" | cut -d ' ' -f 1)"
fi
if [ "$actual" != "$expected" ]; then
  echo "install-oasdiff: SHA256 mismatch for ${archive}" >&2
  echo "  expected ${expected}" >&2
  echo "  actual   ${actual}" >&2
  echo "The download is not the pinned release. Nothing was installed." >&2
  exit 1
fi

tar -xzf "${work_dir}/${archive}" -C "$work_dir" oasdiff
mkdir -p "$bin_dir"
install -m 0755 "${work_dir}/oasdiff" "$target"
echo "install-oasdiff: installed $("$target" --version) at ${target#"${repo_root}/"}"
