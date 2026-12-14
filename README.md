# Deadline

[![timing](https://github.com/GodlyDeveloper1/deadline/actions/workflows/timing.yml/badge.svg)](https://github.com/GodlyDeveloper1/deadline/actions/workflows/timing.yml) [![license](https://img.shields.io/badge/license-Apache--2.0-black)](LICENSE)

**Find out why your real-time system missed its deadline.**

**[Live demo](https://deadline-sandy-ten.vercel.app/app/)** (runs in your browser, no QNX needed) · **[Site](https://deadline-sandy-ten.vercel.app)** · **[Codelab](CODELAB.md)**

Your robot arm, brake controller or infusion pump runs a control loop on QNX. One day it misses a deadline. Today, finding the cause means capturing a kernel trace, opening it in Momentics, and scrolling through millions of events with an expert at your side.

Deadline turns the trace into an answer:

> **Priority inversion caused 4 of 4 missed deadlines in the trace.** `ctl` (prio 50) blocked on a mutex owned by `logger` (prio 10). `logger` was preempted (READY) for 71.75 ms while holding it; `hog` (prio 30) ran 66.56 ms on CPU 0 during the block. **Fix:** `pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT)`.
>
> This is a real diagnosis, from a kernel trace captured on QNX OS 8.0.0 (`samples/pi-off`).

It names the threads, the timestamps and the fix. Then `deadline check` keeps the bug from coming back by failing CI when a timing budget is broken.

| | |
|---|---|
| **QNX version** | QNX Software Development Platform 8.0 (QNX OS 8.0) |
| **Target** | QNX 8.0 x86_64 on QEMU, built with `mkqnximage` |
| **Toolchain** | `qcc` from SDP 8.0 (`-Vgcc_ntox86_64`); `make ARCH=aarch64le` for Arm boards |
| **Host** | Linux or macOS, Node.js 18+, no npm dependencies |
| **License** | Apache-2.0 |

---

## What's in the box

| Part | What it does |
|---|---|
| `target/src/armctl.c` | Demo workload: a 1 kHz robot-arm controller driven by a QNX timer pulse, a low-priority telemetry logger and a medium-priority vision "hog". They share one mutex. `-n` gives `PTHREAD_PRIO_NONE`, the bug; `-i` gives `PTHREAD_PRIO_INHERIT`, the fix. |
| `target/src/dlprobe.c` | A probe you link into any real-time task. Each cycle goes into a lock-free shared-memory ring and is stamped into the kernel trace as user events. |
| `target/src/agent.c` | `deadline-agent`: runs `tracelogger` in ring mode, watches the ring, and on a deadline miss keeps a post-trigger window, then stops the trace. That captures the events *around* the miss. It converts the trace with `traceprinter` and streams the result to the host over TCP. |
| `site/` → `/app` | The same web app and analyzer, bundled to run fully in the browser on the published captures, or on files you drop in. |
| `host/` | Analyzer and web app: traceprinter parser, scheduling model, diagnosis engine, zoomable timeline, AI Explain, timing report, `deadline` CLI and the `deadline-mcp` server. |
| `.github/workflows/timing.yml` | Timing CI: builds the QNX image, boots it in QEMU, runs the workload and fails on a broken budget. |
| `site/` | Product site (Vercel). |

![Deadline diagnosing a real QNX 8.0 capture](docs/screenshot.png)

## Real results on QNX 8.0

Captured on QNX OS 8.0.0 (x86_64, 2 CPUs) in QEMU on 14 Dec 2026. Every run is committed in [`samples/`](samples/) and re-verified daily in CI.

| Run | Misses | Worst response | Deadline's diagnosis |
|---|---|---|---|
| `armctl -n` (PTHREAD_PRIO_NONE) | 9 / 1001 | **83.3 ms** | Priority inversion, 4 of 4 in trace |
| `armctl -i` (PTHREAD_PRIO_INHERIT) | **0** / 1001 | 17.2 ms | No misses |
| `armctl -x longcs` | 97 / 1001 | 65.0 ms | Long blocking, 11 of 12 |
| `armctl -x starve` | 82 / 1001 | 70.2 ms | CPU starvation, 15 of 15 (`hog` prio 60 held CPU 0) |
| `armctl -x overrun` | 1002 / 1002 | 136.7 ms | Execution overrun, 151 of 151 |
| `armctl -x healthy` | 8 / 1002 (0.8%) | 61.0 ms | Late release: emulator timer hiccups, not a code bug |

The VM had no KVM, so QEMU emulated the CPU and timer jitter was about 3–5 ms. The demo therefore ran at 50 Hz (`-p 20000`), with every burst and critical section scaled to match. On hardware the same presets run at 1 kHz (`-p 1000`).

## The bug zoo

`armctl` has one deliberately broken preset per root cause. Each one runs on QNX 8.0 under `deadline-agent`, and Deadline has to name the cause of every missed deadline:

| Preset | What's broken | Expected diagnosis |
|---|---|---|
| `armctl -x inversion` | `PTHREAD_PRIO_NONE` mutex; a priority-30 burst preempts the priority-10 lock owner | Priority inversion |
| `armctl -x longcs` | inheritance on, but the logger holds the lock for 1.5 ms of a 1 ms deadline | Long blocking |
| `armctl -x starve` | a priority-60 thread takes CPU 0 from the priority-50 control loop | CPU starvation |
| `armctl -x overrun` | the control step itself takes 1.3 ms | Execution overrun |
| `armctl -x healthy` | QNX's default `PTHREAD_PRIO_INHERIT` | No misses |

Run all five on the target with `sh ./run-zoo.sh <host-ip>:7878`. Captures go in `samples/`. `host/tools/verify-samples.js` re-checks every capture, both on every push and on a daily schedule, so these claims stay true.

## Architecture

```mermaid
flowchart LR
  subgraph QNX["QNX 8.0 target (QEMU x86_64)"]
    A["armctl<br/>timer pulse 1 kHz<br/>ctl 50 / hog 30 / logger 10"] -- "dlprobe ring<br/>/dev/shmem/deadline-ring" --> G["deadline-agent"]
    A -- "trace_logi / trace_logf<br/>user events" --> K[("kernel event buffers")]
    T["tracelogger -w -r<br/>(ring mode)"] --- K
    G -- "SIGINT on miss + 150 ms" --> T
    G -- "traceprinter" --> X["trace.txt + cycles.csv + meta.json"]
  end
  X -- "TCP 7878 (DLv1 frames)" --> I
  subgraph Host["Host (Linux / macOS)"]
    I["ingest"] --> P["parse + scheduling model"] --> D["diagnosis engine"]
    D --> W["web UI: timeline, findings,<br/>Explain, histograms"]
    D --> C["deadline check (CI)"]
    D --> M["deadline-mcp (AI assistants)"]
    D --> R["timing report (HTML/PDF)"]
  end
```

## Where QNX is used

This section lists exactly where QNX-specific APIs and tools are used, so reviewers can check them.

| File | QNX-specific code |
|---|---|
| `target/src/armctl.c` | `ChannelCreate`, `ConnectAttach(..., _NTO_SIDE_CHANNEL, ...)`, `SIGEV_PULSE_INIT` + `timer_create(CLOCK_MONOTONIC)` for a 1 kHz pulse, `MsgReceivePulse`, `ThreadCtl(_NTO_TCTL_RUNMASK)` to pin threads to one CPU, `ClockCycles()` + `SYSPAGE_ENTRY(qtime)->cycles_per_sec` for calibrated busy work, `pthread_mutexattr_setprotocol` (`PTHREAD_PRIO_NONE` vs the QNX default `PTHREAD_PRIO_INHERIT`), `SCHED_FIFO` priorities, `trace_logi` lock/unlock events |
| `target/src/dlprobe.c` | `shm_open` ring in `/dev/shmem`, `mlock`, `SYSPAGE_ENTRY(qtime)`, `trace_logi` / `trace_logf` user events (codes 400–405) in the kernel event trace, `pthread_self()` as the kernel thread id, `pthread_setname_np` |
| `target/src/agent.c` | Spawns `tracelogger -w -r -c -F1 -k N` (wide events, ring mode, kernel-call class filtered out). Stops it with `SIGINT` so the ring is written. Runs `traceprinter`. Links `-lsocket`. |
| `target/Makefile` | `qcc -Vgcc_ntox86_64` (and `gcc_ntoaarch64le`) |
| `target/image/build-image.sh`, `data_files.custom.in` | `mkqnximage --type=qemu --arch=x86_64` with a `local/snippets/data_files.custom` snippet that bakes the binaries into the image |
| `target/image/deadline.build` | `mkifs` buildfile fragment for custom boards |
| `target/scripts/deploy.sh` | `mkqnximage --getip`. Copies `tracelogger`, `traceprinter` and `libtraceparser.so` from `$QNX_TARGET` if the image lacks them. |
| `host/src/traceparse.js` | Parses `traceprinter` output, including 32-bit `ClockCycles` unwrapping with `CONTROL:TIME`, `THREAD:TH*` state events, `INT_ENTR/INT_EXIT` and `USREVENT` |
| `host/src/model.js`, `diagnose.js` | Uses QNX thread states (`RUNNING`, `READY`, `MUTEX`, `SEM`, `SEND`, `REPLY`, `RECEIVE` and others) to work out the mutex owner: the thread running on the CPU that made the waiter `READY` |

## Quick start

### 0. Host setup (once)

QNX SDP 8.0 hosts are Linux or Windows. On a Mac, use an Ubuntu 24.04 VM; on Intel Macs, VirtualBox 7.1 works with `VBoxManage modifyvm <vm> --nested-hw-virt on`. Inside Ubuntu:

```bash
sudo apt install -y build-essential git qemu-system-x86 qemu-utils bridge-utils net-tools
# install QNX SDP 8.0 with the QNX Software Center (free non-commercial licence via myQNX)
source ~/qnx800/qnxsdp-env.sh
qcc -V            # should list gcc_ntox86_64
```

### 1. Boot QNX 8.0 in QEMU

```bash
mkdir -p ~/qnxvm && cd ~/qnxvm
mkqnximage --type=qemu --arch=x86_64 --clean --run=-h --force
mkqnximage --getip          # e.g. 172.31.1.11   (login root / root)
```

Or bake Deadline into a reproducible image: `./target/image/build-image.sh ~/qnxvm-deadline`.

### 2. Build and deploy the target side

```bash
git clone https://github.com/GodlyDeveloper1/deadline && cd deadline
source ~/qnx800/qnxsdp-env.sh
VMDIR=~/qnxvm ./target/scripts/deploy.sh     # make + scp to /data/home/root/deadline
```

**No SSH?** Under pure software emulation (no `/dev/kvm`), the image's `sshd` can crash at boot (`Memory fault`). In that case, run QEMU with its serial console in your terminal (`-serial mon:stdio`), serve the build from the host, and pull it with QNX's own `curl`:

```bash
# host
cd target && make && mkdir -p ~/serve && cp build/x86_64/* scripts/run-*.sh ~/serve/ \
  && cp $(find $QNX_TARGET/x86_64 \( -name traceprinter -o -name 'libtraceparser.so*' \) -type f) ~/serve/ \
  && cd ~/serve && python3 -m http.server 8000
# QNX shell
mkdir -p /data/home/root/deadline && cd /data/home/root/deadline
for f in armctl deadline-agent run-demo.sh run-zoo.sh traceprinter libtraceparser.so.1; do curl -sSO http://172.31.1.1:8000/$f; done; chmod +x *
```

### 3. Start the host app

```bash
cd host && node bin/deadline.js serve          # http://localhost:8080, agent ingest on tcp/7878
```

### 4. Run the before/after demo on QNX

```bash
ssh root@$(cd ~/qnxvm && mkqnximage --getip)
cd /data/home/root/deadline
sh ./run-demo.sh <host-ip>:7878        # 172.31.1.1 on mkqnximage's bridge
sh ./run-zoo.sh  <host-ip>:7878        # all five bug-zoo presets
# PERIOD=1000 sh ./run-demo.sh ...     # 1 kHz on hardware or with KVM
```

The `pi-off` run lands in the browser with the diagnosis, and the `pi-on` run lands next to it. Pick them in **compare with** to see the histogram and p99 before and after.

## CLI

```text
deadline serve   [--port 8080] [--ingest 7878] [--synthetic]
deadline analyze <run-dir> [--json]
deadline explain <run-dir>
deadline check   (--from <run-dir> | --target <qnx-ip>) [budgets] [--report out.html] [-- workload args]
deadline report  <run-dir> [--compare <run-dir>] [-o report.html]
deadline mcp
```

`deadline check` exits `1` when a budget fails:

```bash
node host/bin/deadline.js check --target 172.31.1.11 --max-miss-rate 0 --p99-us 600 --jitter-p99-us 50 \
     --report timing-report.html -- armctl -i -s 10
```

Budgets: `--max-miss-rate`, `--p99-us` (response time), `--jitter-p99-us` (wake latency), `--max-us`, `--min-cycles`.

## CI: unit tests for timing

`.github/workflows/timing.yml` has two jobs:

- **analyzer**, on `ubuntu-latest`, runs the analyzer tests. It then checks the committed QNX captures in `samples/`: `pi-on` must pass and `pi-off` must fail.
- **qnx-timing**, on a self-hosted runner labelled `qnx` with SDP 8.0 in `~/qnx800`, builds the image and boots QNX 8.0 headless in QEMU. It deploys, runs `deadline check --target` and uploads the timing report. A licensed SDP can't be redistributed to GitHub-hosted runners, which is why this job is self-hosted. Put the runner's public key in `SSH_IDENT` so `check` can log in without a password.

## AI Explain

The **Explain** button sends the diagnosis plus the kernel events of the worst episode to an LLM, and returns a plain-English root cause and the exact code change. To turn it on, put `ANTHROPIC_API_KEY=` (or `OPENAI_API_KEY=`) in `.env` (copy `.env.example`; `.env` is git-ignored). Without a key, a built-in explainer writes the same explanation from the evidence, so it also works offline and in CI.

## Install in one line

```bash
npx -y github:GodlyDeveloper1/deadline serve            # web app + agent ingest
npx -y github:GodlyDeveloper1/deadline analyze <run-dir>
npx -y github:GodlyDeveloper1/deadline check --from <run-dir> --max-miss-rate 0
```

When run through npx, data lives in `~/.deadline` (override with `DEADLINE_DATA`).

## MCP server

AI coding assistants can ask Deadline directly:

```bash
claude mcp add deadline -- npx -y github:GodlyDeveloper1/deadline mcp
```

Tools: `why_missed_deadline`, `list_runs`, `compare_runs`, `check_timing_budget`, `get_trace_window`. For example, ask: *"why did armctl miss its deadline?"*

## How the diagnosis works

1. **Align.** Every cycle's release, wake and completion times come from the probe ring (`CLOCK_MONOTONIC`). The probe also writes a `401` user event at each completion, and the median offset between the two clocks maps cycles onto the trace's `ClockCycles` timeline.
2. **Model.** The `THREAD:TH*` events become per-thread state segments and per-CPU "who was running" segments. `INT_ENTR/INT_EXIT` become interrupt intervals.
3. **Attribute.** For each missed cycle, Deadline works out where the deadline thread's time went:
   - **Blocked on a mutex.** The owner is the thread that ran on the CPU that made the waiter `READY`, confirmed by the probe's unlock event when present. If the owner was itself `READY` while higher-priority threads ran, that's a **priority inversion**. Otherwise it's **long blocking**.
   - **READY while others ran:** CPU starvation, naming who held the CPU.
   - **Interrupt time on its CPU:** interrupt storm, naming the vector.
   - **Woke late while idle:** late release (timer or tick).
   - **Otherwise:** execution overrun.
4. **Group.** Misses caused by the same blocking event count as one episode. Episodes are grouped by cause and by the threads involved.

The unit tests (`host/test`) cover the parser, the diagnosis with and without probe events, all five bug-zoo presets (each miss attributed to the right cause), and the budget checks. They run on **synthetic** traces from `host/tools/synth.js`, which is a simulator, not QNX. Real captures from QNX 8.0 live in `samples/`.

## Limitations

- **QEMU is not hardware.** Without KVM, QEMU emulates the CPU and timer wake-ups jitter by 3–5 ms, with rare 60–90 ms host hiccups. That's why the published samples run at 50 Hz, and why `healthy` shows 0.8% misses that Deadline correctly labels as late releases rather than code bugs. Set budgets for the machine you run on. The diagnosis logic doesn't depend on the absolute numbers.
- **`ClockPeriod()` returns "Not supported" on this QNX 8.0 image**, so the `-t` tick option is ignored there.
- **One deadline thread per run** (the thread marked `target` by the probe). Deadline can still analyze workloads without the probe from the trace alone, but cycle alignment needs the probe's user events.
- **The trace window is the tracelogger ring** (`-k` kernel buffers per CPU). Misses outside the window show up in the statistics but aren't diagnosed.
- **The traceprinter text format** is parsed tolerantly against SDP 8.0's default `-p` format. The `traceparser` C API would be more robust and is on the roadmap.
- **Thread priorities** come from wide-mode trace arguments or the probe. Threads with neither show "prio ?", and the inversion test treats them as competitors.
- **The timing report is evidence, not certification.** It records environment, budgets and results for a safety case; it doesn't replace a qualified tool chain.

## Repository layout

```text
target/   include/dlprobe.h  src/{armctl,dlprobe,agent}.c  Makefile  image/  scripts/
host/     bin/deadline.js  src/  web/  mcp/server.js  test/  tools/synth.js
samples/  real QNX 8.0 captures (pi-off, pi-on)
site/     product site (Vercel)
CODELAB.md  DEVPOST.md  VIDEO_SCRIPT.md
```

Built by **Diaguren Labs**, Lagos · godlydeveloper1@gmail.com · [@DiagurenDev](https://x.com/DiagurenDev)
