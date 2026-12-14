# Find a priority inversion on QNX in 15 minutes

**What you'll build:** a 1 kHz robot-arm control loop on QNX 8.0 that misses its deadline. You'll capture a kernel trace around the miss, let Deadline name the cause, fix it with one line, and lock the fix in with a timing test.

**What you'll learn**

- How a QNX timer pulse drives a periodic real-time thread
- What priority inversion looks like in a QNX kernel event trace
- Why QNX mutexes default to `PTHREAD_PRIO_INHERIT`, and what happens when code turns it off
- How to capture a trace *around* a deadline miss with `tracelogger` in ring mode
- How to turn a timing requirement into a CI check

**You need:** a Linux host (or an Ubuntu VM) with QNX SDP 8.0 installed and Node.js 18+. Setup takes longer than 15 minutes the first time; the 15 minutes start once SDP is installed.

---

## 1. Boot QNX 8.0 in QEMU (3 min)

```bash
source ~/qnx800/qnxsdp-env.sh
mkdir -p ~/qnxvm && cd ~/qnxvm
mkqnximage --type=qemu --arch=x86_64 --clean --run=-h --force
mkqnximage --getip
```

Note the IP address. The image is deliberately open: you log in as `root`, password `root`.

## 2. Build and deploy (3 min)

```bash
git clone https://github.com/GodlyDeveloper1/deadline && cd deadline
VMDIR=~/qnxvm ./target/scripts/deploy.sh
```

`deploy.sh` compiles two programs with `qcc -Vgcc_ntox86_64` and copies them to `/data/home/root/deadline` on the target:

- **`armctl`**, the workload. Three threads share one mutex and are pinned to CPU 0 with `ThreadCtl(_NTO_TCTL_RUNMASK)`:

  | thread | priority | job |
  |---|---|---|
  | `ctl` | 50 | woken by a timer **pulse** every 1 ms; locks the joint state, runs 6 PID loops, unlocks. Deadline: 1 ms. |
  | `hog` | 30 | "vision preprocessing": 4 ms CPU bursts every ~20 ms |
  | `logger` | 10 | copies joint state to telemetry, holding the same mutex for 400 µs |

- **`deadline-agent`**, the monitor. It starts `tracelogger -w -r` (wide events, **ring mode**: the kernel keeps only the most recent events in memory), runs the workload, and reads every cycle from the probe's shared-memory ring. On the first miss it waits 150 ms, then stops `tracelogger`, which writes the ring to disk. So the trace holds the events just before and just after the miss.

Start the host app in a second terminal:

```bash
cd deadline/host && node bin/deadline.js serve
```

Open http://localhost:8080.

## 3. Run the broken version (2 min)

```bash
ssh root@<qnx-ip>
cd /data/home/root/deadline
./deadline-agent -H <host-ip>:7878 -l pi-off -W 3000 -- ./armctl -n -p 20000 -s 20
```

(On mkqnximage's network the host is `172.31.1.1`.) This is real output from QNX 8.0 under QEMU without KVM. The scripts run at 50 Hz there (`-p 20000`); add `-p 1000` for 1 kHz on hardware.

```text
armctl: scenario pi-off, 20000 us period, 20000 us deadline, ... mutex PTHREAD_PRIO_NONE, cpu 0, 20 s
agent: deadline miss #1 at cycle 408 (78012.5 us) - capturing trace
agent: trace written to /tmp/deadline/pi-off/trace.kev
armctl: 1001 cycles, 9 deadline misses (0.90%), worst response 83309.7 us
agent: host says: OK 20261214T172032-pi-off: Priority inversion caused 4 of 4 missed deadlines in the trace (100%).
```

## 4. Read the diagnosis (3 min)

In the browser:

1. The **headline** says what went wrong and how often.
2. **Response time per cycle**: the red spikes are cycles that finished after their 1 ms deadline.
3. **Scheduler timeline**: click **Worst miss**. Read it top to bottom:
   - `logger` locks the mutex (it was running, so nobody else needed the CPU).
   - `hog` wakes. Priority 30 beats `logger`'s 10, so `logger` goes **READY** (yellow) *while still holding the mutex*.
   - The timer pulse wakes `ctl`. It tries to lock and goes **MUTEX** (red).
   - `ctl` has priority 50, but it waits for `hog`, priority 30, to finish its whole 4 ms burst, because only after that can `logger` run and unlock.

   That's **priority inversion**: a high-priority thread effectively runs at the priority of a low-priority one, and a medium-priority thread jumps the queue.
4. The **finding card** lists the evidence with timestamps and gives the fix. Click **Explain** for a plain-English walkthrough and the exact code change. This uses your LLM key from `.env` if you set one, or the built-in explainer if not.

**How Deadline knew who owned the mutex.** In QNX, when the owner unlocks a contended mutex, the kernel makes the waiter `READY` on the owner's CPU. So the thread running on that CPU just before `ctl` became `READY` is the owner. The probe's unlock user event (`405`) confirms it.

## 5. Fix it and prove it (2 min)

Open `target/src/armctl.c`:

```c
int proto = cfg.inherit ? PTHREAD_PRIO_INHERIT : PTHREAD_PRIO_NONE;
pthread_mutexattr_setprotocol(&ma, proto);
```

`PTHREAD_PRIO_NONE` is how code ported from Linux often arrives: on Linux, `PTHREAD_PRIO_NONE` is the default. On QNX the default is **`PTHREAD_PRIO_INHERIT`**. With inheritance on, the moment `ctl` blocks, `logger` is boosted to priority 50, preempts `hog`, finishes its 400 µs and unlocks.

Run the fixed version (`-i`):

```bash
./deadline-agent -H <host-ip>:7878 -l pi-on -W 3000 -- ./armctl -i -p 20000 -s 20
```

In the browser, select `pi-on` and set **compare with** to `pi-off`. On our real QNX 8.0 run, misses went from 9 to **0** and the worst response from 83.3 ms to 17.2 ms.

## 6. Make it a test (2 min)

```bash
node host/bin/deadline.js check --target <qnx-ip> --max-miss-rate 0 --p99-us 600 -- armctl -i -s 10   # PASS, exit 0
node host/bin/deadline.js check --target <qnx-ip> --max-miss-rate 0 --p99-us 600 -- armctl -n -s 10   # FAIL, exit 1
```

(`--target` uses ssh. For CI, boot the image with `SSH_IDENT=~/.ssh/id_ed25519.pub ./target/image/build-image.sh` so no password is needed.)

`.github/workflows/timing.yml` runs the same check on every push. Add `--report timing-report.html` to keep a timing report: print it to PDF and attach it to your safety case.

## Bonus: the bug zoo (5 min)

```bash
sh ./run-zoo.sh <host-ip>:7878
```

This runs four more broken presets, plus the fixed one. Before you open each result, guess the cause:

| Preset | Hint |
|---|---|
| `longcs` | Inheritance is on, and it still misses. Who holds the lock, and for how long? |
| `starve` | Nobody is blocked on a lock. Look for who owns the CPU while `ctl` sits in READY. |
| `overrun` | Nothing else is running. |

Then check your guesses against Deadline's findings.

## Recap

- QNX timer pulses (`timer_create` + `SIGEV_PULSE_INIT` + `MsgReceivePulse`) give you a precise periodic thread.
- A miss is only explained by *what the other threads were doing*. The kernel event trace records that, and ring mode captures it around the miss.
- Priority inversion shows up as: the waiter is in `MUTEX`, the owner is `READY`, and a middle-priority thread is `RUNNING`.
- Keep QNX's `PTHREAD_PRIO_INHERIT` default, or use `PTHREAD_PRIO_PROTECT` with a ceiling.
- Timing requirements belong in CI next to your unit tests.

**Next:** run `deadline-agent` on your own workload. Link `target/src/dlprobe.c`, call `dl_probe_thread()` once per thread and `dl_probe_record()` once per cycle.
