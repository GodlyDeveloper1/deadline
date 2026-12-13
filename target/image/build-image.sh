#!/usr/bin/env bash
# Reproducible QNX 8.0 QEMU image with Deadline baked in (via mkqnximage snippets).
#   source ~/qnx800/qnxsdp-env.sh && ./target/image/build-image.sh [vmdir]
# Boots headless; then: ssh root@$(cd VMDIR && mkqnximage --getip)
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VMDIR=${1:-$HOME/qnxvm-deadline}
: "${QNX_TARGET:?Run: source ~/qnx800/qnxsdp-env.sh}"
make -C "$ROOT" ARCH=x86_64
mkdir -p "$VMDIR/local/snippets"
sed "s#@ROOT@#$ROOT#g" "$ROOT/image/data_files.custom.in" > "$VMDIR/local/snippets/data_files.custom"
cd "$VMDIR"
mkqnximage --type=qemu --arch=x86_64 --hostname=deadline ${SSH_IDENT:+--ssh-ident=$SSH_IDENT} --clean --build --force
mkqnximage --run=-h
echo "VM IP: $(mkqnximage --getip)"
