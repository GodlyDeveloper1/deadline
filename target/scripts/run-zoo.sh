#!/bin/sh
# Runs on the QNX target: every bug-zoo scenario under deadline-agent.
#   sh ./run-zoo.sh [host:port] [seconds]
# PERIOD (us) defaults to 20000 (50 Hz) for QEMU without KVM; use PERIOD=1000 on hardware.
HOST=$1
SECS=${2:-12}
PERIOD=${PERIOD:-20000}
D=$(cd "$(dirname "$0")" && pwd)
export PATH="$D:$PATH"
export LD_LIBRARY_PATH="$D:$LD_LIBRARY_PATH"
H=""
[ -n "$HOST" ] && H="-H $HOST"
for s in inversion longcs starve overrun healthy; do
  echo "### armctl -x $s"
  deadline-agent $H -l "$s" -W 3000 -o "/tmp/deadline/$s" -- armctl -x "$s" -p "$PERIOD" -s "$SECS"
  echo
done
