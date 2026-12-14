# Deadline: find out why your real-time system missed its deadline

**Category:** Developer Tooling & Host Tools · also entered for Best use of QNX-specific Technologies and Best Codelab

## Inspiration

Control loops on QNX are where software touches the physical world: robot arms, brake controllers, infusion pumps, PLCs. When one misses a deadline, the cause is almost never in the loop. It's in what the *other* threads, locks and interrupts were doing at that moment. QNX records all of it in the kernel event trace. Reading it means opening Momentics, scrolling through millions of events, and knowing exactly what a `MUTEX` → `READY` transition on one CPU implies about a thread on another. Most teams have one person who can do that, and that person is busy.

We wanted the answer a senior real-time engineer would give, with the evidence attached, in seconds. And we wanted the answer to stay true, as a test that fails the build.

## What it does

Deadline turns a QNX kernel trace into an answer.

1. **Capture around the miss.** `deadline-agent` runs on the QNX target. It starts `tracelogger` in **ring mode** (wide events), launches your real-time task, and reads every cycle from a lock-free shared-memory probe. On the first missed deadline it keeps 150 ms more, then stops tracelogger. The trace holds exactly the events before and after the miss. The agent converts it with `traceprinter` and streams it to the host over TCP.
2. **Diagnose with evidence.** The host app rebuilds the schedule from `THREAD:TH*` state events, aligns every control cycle onto the trace clock using the probe's user events, and attributes each missed cycle's lost time. The result is **priority inversion**, **long blocking**, **CPU starvation**, **interrupt storm**, **late release** or **execution overrun**, with the threads, priorities, timestamps and the QNX fix (`PTHREAD_PRIO_INHERIT`, `PTHREAD_PRIO_PROTECT`, priority changes, adaptive partitioning, `InterruptAttachEvent`, `ClockPeriod`).
3. **See it.** A zoomable per-CPU and per-thread timeline jumps to the worst miss. A response-time strip shows every cycle, and a before/after histogram shows p99 dropping.
4. **Explain.** One click sends the diagnosis plus the kernel events of the worst episode to an LLM. It returns the root cause in plain English and the exact code diff. It works offline too, with a built-in explainer.
5. **Prove it in CI.** `deadline check --target <qnx-ip> --max-miss-rate 0 --p99-us 600 -- armctl -i` runs the workload on QNX in QEMU and exits 1 when a timing budget breaks. A GitHub Actions workflow builds the image with `mkqnximage`, boots it headless, deploys and checks. It produces an HTML/PDF **timing report** for safety and certification evidence.
6. **Ask from your editor.** `deadline-mcp` is an MCP server, so Claude Code, Cursor and other assistants can ask *"why did armctl miss its deadline?"* and get structured findings.

**Real results on QNX OS 8.0.0** (QEMU x86_64, captured 14 Dec 2026, all committed in `samples/`):
- `armctl -n` (PTHREAD_PRIO_NONE): 9 misses, worst **83.3 ms**. Deadline: *"Priority inversion caused 4 of 4 missed deadlines in the trace. ctl (prio 50) blocked on a mutex owned by logger (prio 10); logger was preempted for 71.75 ms; hog (prio 30) ran 66.56 ms on CPU 0 during the block."*
- `armctl -i` (PTHREAD_PRIO_INHERIT): **0 misses**, worst 17.2 ms.
- Bug zoo: long blocking 11/12, CPU starvation 15/15, execution overrun 151/151. The healthy run's 0.8% misses are correctly labelled as emulator late releases, not code bugs.

**Try it with no install:** the live demo at `https://deadline-sandy-ten.vercel.app/app/` runs the same analyzer in your browser on our published QNX 8.0 captures, and on any traceprinter file you drop in.

**Don't trust us, break it.** `armctl` ships a bug zoo with one broken preset per root cause: inversion, long blocking, starvation and overrun, plus the healthy fix. Deadline must name the cause of every miss. A daily CI job re-verifies every published capture.

The demo workload, `armctl`, is a 1 kHz robot-arm controller. It's woken by a QNX timer **pulse** and shares a mutex with a low-priority telemetry logger, while a medium-priority vision task bursts the CPU. With `PTHREAD_PRIO_NONE`, which is how code ported from Linux often arrives, it misses deadlines through classic priority inversion. With QNX's default `PTHREAD_PRIO_INHERIT`, the misses go to zero.

## How we built it

**Target (C, QNX SDP 8.0, `qcc -Vgcc_ntox86_64`):**
- `armctl`: `ChannelCreate`, `ConnectAttach(_NTO_SIDE_CHANNEL)`, `SIGEV_PULSE_INIT`, `timer_create`, `MsgReceivePulse`; three `SCHED_FIFO` threads pinned with `ThreadCtl(_NTO_TCTL_RUNMASK)`; busy work calibrated with `ClockCycles()` and `SYSPAGE_ENTRY(qtime)->cycles_per_sec`
- `dlprobe`: a memory-locked shared-memory ring in `/dev/shmem`, plus `trace_logi` / `trace_logf` user events (cycle start and end, miss, thread table, lock and unlock) written into the kernel trace
- `deadline-agent`: `tracelogger -w -r -c -F1 -k N` in ring mode, stopped with `SIGINT` on trigger; `traceprinter`; a TCP stream to the host (`-lsocket`)
- A reproducible image via `mkqnximage --type=qemu --arch=x86_64` with a `local/snippets` file, plus an `mkifs` buildfile fragment for real boards

**Host (Node.js, zero dependencies):** a tolerant traceprinter parser with 32-bit `ClockCycles` unwrapping, a scheduling model, the diagnosis engine, an HTTP and TCP ingest server, a canvas timeline UI, the CLI, the timing report and the MCP server. Unit tests run on simulated traces; real QNX 8.0 captures are committed in `samples/`.

**Key insight: who owns the mutex?** A QNX kernel trace doesn't record the owner of an uncontended userspace mutex. But when the owner unlocks a *contended* mutex, the kernel makes the waiter `READY` on the owner's CPU. So the thread running on that CPU just before the waiter's `MUTEX` → `READY` transition is the owner. Deadline uses that rule on any QNX trace, and confirms it with the probe's unlock events when they're present.

## Challenges

- **Capturing the moment, not the hour.** Linear tracing at 1 kHz produces a flood of events. Ring mode plus a post-trigger window gives a small trace centred on the miss.
- **Two clocks.** Cycles are timed with `CLOCK_MONOTONIC`; the trace uses 32-bit `ClockCycles` that wrap every couple of seconds. The probe's cycle-end user events give a median offset that aligns them.
- **Developing for QNX from a 2018 Intel MacBook.** SDP 8.0 hosts are Linux or Windows, so the setup is Mac → VirtualBox → Ubuntu 24.04 (headless, driven over SSH) → QEMU → QNX 8.0. Nested KVM wasn't available, so QNX ran under pure emulation. The image's `sshd` crashed at boot, so binaries reached QNX through its serial console and its own `curl`.
- **Real traces broke three assumptions.** QNX 8.0's traceprinter prints full 64-bit timestamps, interrupts arrive as `INTERRUPT:INT_DELIVER`, and each CPU's ring buffer ends at a different time. Fixing all three against real captures is what made the diagnosis 100% on the samples.

## Accomplishments

- Root cause, threads and fix in seconds, from a trace that would take an expert an afternoon
- Works from the kernel trace alone; the probe makes it more precise but isn't required
- A real CI gate for timing, on real QNX, with a report you can attach to a safety case

## What we learned

QNX's defaults are good: mutexes inherit priority unless you tell them not to. The dangerous code is code that *explicitly* opts out, usually because it was written for another OS. Ring-mode tracing is underused, and it's the right tool for intermittent timing bugs.

## What's next

- Switch from traceprinter text to the `traceparser` C API on the target
- Multiple deadline threads per run, and SMP migration analysis
- Adaptive-partitioning budget suggestions computed from the measured load
- A Momentics plug-in that opens Deadline's findings at the right event

## Built with

QNX SDP 8.0 · QNX OS 8.0 · qcc · mkqnximage · QEMU · tracelogger · traceprinter · C · Node.js · MCP · GitHub Actions · Vercel

**Install:** `npx -y github:GodlyDeveloper1/deadline serve` · MCP: `claude mcp add deadline -- npx -y github:GodlyDeveloper1/deadline mcp`

**Links:** Live demo `https://deadline-sandy-ten.vercel.app/app/` · GitHub `https://github.com/GodlyDeveloper1/deadline` · Site `https://deadline-sandy-ten.vercel.app` · Codelab `https://deadline-sandy-ten.vercel.app/codelab`
