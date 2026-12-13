#!/bin/sh
# Runs on the QNX target. Before/after demo: priority inheritance OFF, then ON.
#   sh ./run-demo.sh [host:port] [seconds]
HOST=$1
SECS=${2:-8}
D=$(cd "$(dirname "$0")" && pwd)
export PATH="$D:$PATH"
export LD_LIBRARY_PATH="$D:$LD_LIBRARY_PATH"
H=""
[ -n "$HOST" ] && H="-H $HOST"
echo "### 1/2  armctl with PTHREAD_PRIO_NONE (the bug)"
deadline-agent $H -l pi-off -o /tmp/deadline/pi-off -- armctl -n -s "$SECS"
echo
echo "### 2/2  armctl with PTHREAD_PRIO_INHERIT (the fix)"
deadline-agent $H -l pi-on -o /tmp/deadline/pi-on -- armctl -i -s "$SECS"
