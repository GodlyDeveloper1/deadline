# Real QNX 8.0 captures

Every folder here is one `deadline-agent` run on **QNX OS 8.0.0** (x86_64, 2 CPUs) under QEMU, captured on 14 Dec 2026. Each folder holds `meta.json`, `cycles.csv` and `trace.txt` (traceprinter output of a ring-mode `tracelogger -w` capture), exactly as streamed to the host.

These ran without KVM (software emulation). The emulated timer jitter there is about 3–5 ms, so `armctl` ran at 50 Hz (`-p 20000`) with every timing scaled to match. On hardware the same presets run at 1 kHz (`-p 1000`).

| Folder | Command | Misses | Deadline's diagnosis |
|---|---|---|---|
| `inversion` | `armctl -x inversion` | 14 / 1002 | Priority inversion, 4 of 4 in trace |
| `longcs` | `armctl -x longcs` | 97 / 1001 | Long blocking, 11 of 12 in trace |
| `starve` | `armctl -x starve` | 82 / 1001 | CPU starvation, 15 of 15 in trace |
| `overrun` | `armctl -x overrun` | 1002 / 1002 | Execution overrun, 151 of 151 in trace |
| `healthy` | `armctl -x healthy` | 8 / 1002 (0.8%) | Late release (emulator timer hiccups) |
| `pi-off` | `armctl -n` | 9 / 1001, worst 83.3 ms | Priority inversion, 4 of 4 in trace |
| `pi-on` | `armctl -i` | **0** / 1001, worst 17.2 ms | No misses |

"In trace" counts the misses that fall inside the captured kernel-trace window (3 s after the first miss). The miss totals cover the whole run.

To re-check every claim above: `node host/tools/verify-samples.js` (CI also runs this daily).
To open one: `node host/bin/deadline.js analyze samples/pi-off`
