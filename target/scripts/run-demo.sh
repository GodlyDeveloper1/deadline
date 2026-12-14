#!/bin/sh
# Runs on the QNX target. Before/after demo: priority inheritance OFF, then ON.
#   sh ./run-demo.sh [host:port] [seconds]
# PERIOD (us) defaults to 20000 (50 Hz) for QEMU without KVM; use PERIOD=1000 on hardware.
HOST=$1
SECS=${2:-12}
PERIOD=${PERIOD:-20000}
D=$(cd "$(dirname "$0")" && pwd)
export PATH="$D:$PATH"
export LD_LIBRARY_PATH="$D:$LD_LIBRARY_PATH"
H=""
[ -n "$HOST" ] && H="-H $HOST"
echo "### 1/2  armctl with PTHREAD_PRIO_NONE (the bug)"
deadline-agent $H -l pi-off -W 3000 -o /tmp/deadline/pi-off -- armctl -n -p "$PERIOD" -s "$SECS"
echo
echo "### 2/2  armctl with PTHREAD_PRIO_INHERIT (the fix)"
deadline-agent $H -l pi-on -W 3000 -o /tmp/deadline/pi-on -- armctl -i -p "$PERIOD" -s "$SECS"
