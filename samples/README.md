# Real QNX 8.0 captures

Each folder is one `deadline-agent` run on QNX 8.0 (x86_64, QEMU): `meta.json`, `cycles.csv` and `trace.txt`, exactly as streamed to the host.

- `pi-off/`: `armctl -n` (PTHREAD_PRIO_NONE): priority inversion, missed deadlines
- `pi-on/`: `armctl -i` (PTHREAD_PRIO_INHERIT): the fix

Analyze one with: `node host/bin/deadline.js analyze samples/pi-off`
