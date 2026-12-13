# Demo video script (under 3 minutes)

**Setup before recording.** Ubuntu VM full screen at 1920×1080. Three windows: left, a terminal with ssh into QNX in QEMU; right, Firefox on `http://localhost:8080`; a second terminal for `deadline check`. QNX VM booted, binaries deployed, `deadline serve` running, runs list empty. Increase terminal font to 18 pt.

| Time | On screen | Voice-over |
|---|---|---|
| 0:00–0:12 | Product site hero: the event field collapses into one bar. | "Your robot missed a deadline. The kernel trace has two million events. Deadline finds the one that matters." |
| 0:12–0:25 | Terminal: `uname -a` on the QNX shell shows QNX 8.0 x86_64; `ls` shows armctl and deadline-agent. | "This is QNX 8.0 running in QEMU. armctl is a 1 kHz robot-arm controller, woken by a QNX timer pulse. It shares a mutex with a low-priority logger, while a vision task bursts the CPU." |
| 0:25–0:45 | Run `./deadline-agent -H 10.x.x.x:7878 -l pi-off -- ./armctl -n -s 8`. Live lines tick; "deadline miss #1 … capturing trace" appears. | "Run it under deadline-agent. Misses start straight away. On the first one, the agent saves the kernel trace from the moments around it and streams it to my laptop." |
| 0:45–1:15 | Browser: the run appears live. Headline: "Priority inversion caused N of N missed deadlines." Scroll to the strip chart's red spikes. Click **Worst miss**; the timeline zooms in. Hover over hog, logger and ctl. | "Deadline names the cause. Priority inversion. Here's the worst miss: the logger, priority 10, holds the mutex. The vision task, priority 30, preempts it. And our control thread, priority 50, sits blocked for four milliseconds against a one-millisecond deadline." |
| 1:15–1:40 | Click **Explain**. The drawer slides in with the plain-English cause and a diff changing `PTHREAD_PRIO_NONE` to `PTHREAD_PRIO_INHERIT`. | "Explain sends that evidence to an LLM and returns the root cause and the exact code change: turn priority inheritance back on." |
| 1:40–2:00 | Terminal: run again with `-i` (label pi-on). Browser: select pi-on, compare with pi-off. Zero misses, the histogram tail disappears, p99 drops. | "Same workload with inheritance on. Zero misses. The jitter goes flat, and p99 drops from thousands of microseconds to a few hundred." |
| 2:00–2:30 | Second terminal: `deadline check --target $QNX_IP --max-miss-rate 0 --p99-us 600 -- armctl -n` → red FAIL, exit 1. Then the same with `-i` → green PASS. Briefly show `.github/workflows/timing.yml`. | "Then lock it in. deadline check runs the workload on QNX and fails the build when a timing budget breaks. Unit tests, for timing." |
| 2:30–2:45 | Terminal: Claude Code with deadline-mcp. Ask "why did armctl miss its deadline?" and get the structured answer. | "And your AI assistant can ask Deadline directly, through MCP." |
| 2:45–2:58 | Product site: Codelab page, then the GitHub repo README "Where QNX is used". | "Deadline. Built on QNX 8.0, open source, with a fifteen-minute codelab. Find out why your real-time system missed its deadline." |

**Recording tips**
- Record the QNX parts live, not mocked. Judges check for real QNX.
- If QEMU timing is noisy, run `-s 8` once before recording so the VM warms up.
- Keep the voice natural, and cut pauses in editing rather than speeding up the voice.
