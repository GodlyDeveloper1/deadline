#!/bin/sh
# Runs on the QNX target: every bug-zoo scenario under deadline-agent.
#   sh ./run-zoo.sh [host:port] [seconds]
HOST=$1
SECS=${2:-8}
D=$(cd "$(dirname "$0")" && pwd)
export PATH="$D:$PATH"
export LD_LIBRARY_PATH="$D:$LD_LIBRARY_PATH"
H=""
[ -n "$HOST" ] && H="-H $HOST"
for s in inversion longcs starve overrun healthy; do
  echo "### armctl -x $s"
  deadline-agent $H -l "$s" -o "/tmp/deadline/$s" -- armctl -x "$s" -s "$SECS"
  echo
done
