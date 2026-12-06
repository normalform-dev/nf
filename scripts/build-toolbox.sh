#!/usr/bin/env bash
# Builds nf's MCP Toolbox sidecar (toolbox/sidecar) against the MCP Toolbox submodule pinned at vendor/mcp-toolbox,
# and writes the binary where nf looks for it: .nf/toolbox/nf-toolbox-sidecar, or $NF_TOOLBOX_DIR. Nothing it writes
# is committed; .nf is ignored by git.
#
#   scripts/build-toolbox.sh        (npm run build:toolbox)
#
# It needs git and Go 1.27.4 or newer. An older Go (1.21 or later) downloads 1.27.4 by itself unless GOTOOLCHAIN
# forbids it. The first build downloads Toolbox's Go modules and takes about a minute.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
out=${NF_TOOLBOX_DIR:-$root/.nf/toolbox}

if ! command -v go >/dev/null 2>&1; then
  echo "build-toolbox.sh: Go is needed (1.27.4 or newer): https://go.dev/dl/" >&2
  exit 1
fi

if [ ! -f "$root/vendor/mcp-toolbox/go.mod" ]; then
  git -C "$root" submodule update --init vendor/mcp-toolbox
fi

mkdir -p "$out"
(cd "$root/toolbox/sidecar" && go build -trimpath -o "$out/nf-toolbox-sidecar" .)
echo "$out/nf-toolbox-sidecar"
