#!/usr/bin/env bash
# Build armctl + deadline-agent with qcc and copy them (plus tracelogger/traceprinter
# if the image lacks them) to a running QNX 8.0 QEMU VM made by mkqnximage.
#   source ~/qnx800/qnxsdp-env.sh
#   VMDIR=~/qnxvm ./target/scripts/deploy.sh          # IP found with mkqnximage --getip
#   QNX_IP=192.168.x.y ./target/scripts/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${QNX_TARGET:?Run: source ~/qnx800/qnxsdp-env.sh}"
VMDIR=${VMDIR:-$HOME/qnxvm}
IP=${QNX_IP:-$(cd "$VMDIR" && mkqnximage --getip)}
ARCH=${ARCH:-x86_64}
O="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR"
REMOTE=${REMOTE_DIR:-/data/home/root/deadline}

echo "==> building for $ARCH"
make ARCH="$ARCH"
echo "==> target $IP:$REMOTE  (root password on mkqnximage images is 'root' unless you set --ssh-ident)"
ssh $O root@"$IP" "mkdir -p $REMOTE"
FILES=(build/$ARCH/armctl build/$ARCH/deadline-agent scripts/run-demo.sh scripts/run-zoo.sh)
if ! ssh $O root@"$IP" 'command -v tracelogger >/dev/null && command -v traceprinter >/dev/null'; then
  echo "==> image has no tracelogger/traceprinter; copying them from the SDP"
  for f in tracelogger traceprinter; do FILES+=("$(find "$QNX_TARGET/$ARCH" -type f -name $f | head -1)"); done
  for f in $(find "$QNX_TARGET/$ARCH" -name 'libtraceparser.so*' | head -2); do FILES+=("$f"); done
fi
scp $O "${FILES[@]}" root@"$IP":"$REMOTE"/
HOSTIP=$(ip route get "$IP" | sed -n 's/.* src \([0-9.]*\).*/\1/p')
echo
echo "Done. On the QNX shell (ssh root@$IP):"
echo "  cd $REMOTE && sh ./run-demo.sh $HOSTIP:7878"
