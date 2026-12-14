'use strict';
// Automatic root-cause diagnosis of missed deadlines from a QNX kernel trace.
// For every missed cycle we look at what the deadline thread was doing between
// its release and its completion, attribute the lost time, and name the threads,
// timestamps and the QNX fix. Episodes (one blocking event can cause several
// consecutive misses) are de-duplicated and findings are grouped by cause.
const { timeByState, runnersOn, runningAt, clip, BLOCKED, DL } = require('./model');

const us = (ns) => Math.round(ns / 100) / 10;
const ms = (ns) => (ns / 1e6).toFixed(2);
const at = (ns) => `+${(ns / 1e9).toFixed(6)} s`;

const FIX = {
  priority_inversion: (f) => ({
    summary: `Enable priority inheritance on the mutex shared by ${f.target} and ${f.owner}.`,
    code: [
      'pthread_mutexattr_t attr;',
      'pthread_mutexattr_init(&attr);',
      '/* QNX default is PTHREAD_PRIO_INHERIT - do not override it with PTHREAD_PRIO_NONE */',
      'pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT);',
      'pthread_mutex_init(&joints_mtx, &attr);',
    ].join('\n'),
    alternatives: [
      `Use PTHREAD_PRIO_PROTECT with a ceiling of at least ${f.targetPrio} (pthread_mutexattr_setprioceiling).`,
      `Shorten ${f.owner}'s critical section: copy the shared data out under the lock and do the slow work after unlocking.`,
      `Put ${f.intruders.join(', ')} in an adaptive partition (aps) so it cannot consume the budget ${f.target} depends on.`,
    ],
  }),
  long_blocking: (f) => ({
    summary: `${f.target} waits ${f.blockedMs} ms on ${f.resource} held by ${f.owner || 'another thread'}; the critical section is longer than the deadline allows.`,
    code: '/* Hold the lock only to copy state, then work on the copy */\npthread_mutex_lock(&m);\nmemcpy(&snapshot, &shared, sizeof snapshot);\npthread_mutex_unlock(&m);\nprocess(&snapshot);',
    alternatives: ['Double-buffer the shared state so the deadline thread never waits.', 'Split the critical section; move I/O and formatting outside the lock.'],
  }),
  cpu_starvation: (f) => ({
    summary: `${f.target} was ready to run but ${f.hogs.join(', ')} kept the CPU. Raise ${f.target}'s priority above them or cap them with adaptive partitioning.`,
    code: `struct sched_param sp = { .sched_priority = ${Math.max(f.targetPrio || 0, f.maxHogPrio || 0) + 1} };\npthread_setschedparam(ctl_thread, SCHED_FIFO, &sp);\n/* or cap the competitors:  aps create -b 20 vision ; on -Xaps=vision <cmd> */`,
    alternatives: ['Move the competing threads to another CPU with a runmask (ThreadCtl _NTO_TCTL_RUNMASK).', 'Use SCHED_SPORADIC for the background work.'],
  }),
  interrupt_storm: (f) => ({
    summary: `IRQ ${f.vectors.join(', ')} fired ${f.irqCount} times (${f.irqMs} ms) on CPU ${f.cpu} during the cycle.`,
    code: '/* Handle the device in a thread instead of a long ISR */\nSIGEV_INTR_INIT(&ev);\nint id = InterruptAttachEvent(irq, &ev, _NTO_INTR_FLAGS_TRK_MSK);\n/* ... InterruptWait() in a thread at a priority below the deadline thread */',
    alternatives: ['Coalesce interrupts at the device (lower the interrupt rate).', 'Route the IRQ to a different CPU than the deadline thread.'],
  }),
  late_release: (f) => ({
    summary: `${f.target} woke ${f.latencyUs} us after its release time while it was not competing for the CPU - timer resolution or tick alignment.`,
    code: 'struct _clockperiod cp = { .nsec = 100000, .fract = 0 };\nClockPeriod(CLOCK_REALTIME, &cp, NULL, 0); /* 100 us tick */',
    alternatives: ['Make the period a whole multiple of the system tick.', 'Drive the loop from a hardware timer interrupt.'],
  }),
  execution_overrun: (f) => ({
    summary: `${f.target} itself ran for ${f.runUs} us - its own work is longer than the ${f.deadlineUs} us deadline.`,
    code: '/* Profile the cycle body; move non-critical work to a lower-priority thread */',
    alternatives: ['Split the work across cycles.', 'Pin to a less loaded CPU.'],
  }),
};

const TITLES = {
  priority_inversion: 'Priority inversion',
  long_blocking: 'Long blocking on a shared resource',
  cpu_starvation: 'CPU starvation',
  interrupt_storm: 'Interrupt storm',
  late_release: 'Late release (timer)',
  execution_overrun: 'Execution overrun',
};

function diagnose(model) {
  const { threads, meta } = model;
  const deadlineNs = (meta.deadline_us || meta.period_us || 1000) * 1000;
  const tgt = threads.get(model.targetKey);
  const name = (k) => (threads.get(k) ? threads.get(k).name : k);
  const prio = (k) => (threads.get(k) ? threads.get(k).prio : null);
  const label = (k) => `${name(k)}${prio(k) != null ? ` (prio ${prio(k)})` : ''}`;
  const misses = model.alignedCycles.filter((c) => c.done - c.release > deadlineNs);
  const episodes = new Map(); // dedupe key -> finding instance
  const perMiss = [];

  if (!tgt) {
    return { findings: [], perMiss, summary: 'Deadline thread not found in the trace.', missesInTrace: misses.length };
  }
  // The CPU the deadline thread actually runs on (most running time), not merely its first one:
  // a thread is often created on one CPU and pinned to another with a runmask.
  const tCpu = (() => {
    const byCpu = new Map();
    for (const s of tgt.segs) if (s.s === 'RUNNING') byCpu.set(s.cpu, (byCpu.get(s.cpu) || 0) + (s.t1 - s.t0));
    let best = 0, bestNs = -1;
    for (const [c, ns] of byCpu) if (ns > bestNs) { best = c; bestNs = ns; }
    return best;
  })();

  for (const c of misses) {
    const a = c.release, b = c.done;
    const st = timeByState(tgt, a, b);
    const causes = [];

    // 1. Blocking on a mutex: who owned it, and was the owner itself preempted?
    for (const s of tgt.segs) {
      if (s.t1 <= a || s.t0 >= b || !BLOCKED.has(s.s)) continue;
      const dur = s.t1 - s.t0;
      if (dur < deadlineNs * 0.2) continue;
      let ownerKey = null;
      // Probe user events: the last DL_EV_UNLOCK before the waiter became ready names the owner.
      for (let i = model.users.length - 1; i >= 0; i--) {
        const u = model.users[i];
        if (u.t > s.t1 + 1000) continue;
        if (u.t < s.t0) break;
        if (u.code === DL.UNLOCK && u.d0 !== tgt.tid) { ownerKey = `${tgt.pid}:${u.d0}`; break; }
      }
      // Generic QNX inference: the thread running on the CPU that made the waiter READY.
      if (!ownerKey && s.endCpu !== undefined) {
        const k = runningAt(model, s.endCpu, s.t1 - 1);
        if (k && k !== tgt.key) ownerKey = k;
      }
      if (s.s === 'MUTEX' && ownerKey && threads.has(ownerKey)) {
        const owner = threads.get(ownerKey);
        const ownerSt = timeByState(owner, s.t0, s.t1);
        const ownerCpu = (owner.segs.find((x) => x.s === 'RUNNING' && x.t1 > s.t0 && x.t0 < s.t1) || {}).cpu ?? tCpu;
        const intr = runnersOn(model, ownerCpu, s.t0, s.t1, new Set([ownerKey, tgt.key]));
        // Threads above the deadline thread's own priority are starvation, not inversion.
        const above = [...intr.entries()].filter(([k]) => prio(k) != null && tgt.prio != null && prio(k) >= tgt.prio).sort((x, y) => y[1] - x[1]);
        const aboveNs = above.reduce((acc, [, v]) => acc + v, 0);
        if (aboveNs > dur * 0.3) {
          causes.push({
            kind: 'cpu_starvation', ns: dur, epKey: `st:${above.map((h) => h[0]).join(',')}:${Math.floor(a / 1e8)}`,
            target: name(tgt.key), targetPrio: tgt.prio, hogs: above.slice(0, 3).map(([k]) => name(k)),
            maxHogPrio: Math.max(...above.map(([k]) => prio(k) || 0)),
            evidence: [`${at(s.t0)}  ${label(tgt.key)} waited on a mutex held by ${label(ownerKey)}`,
              ...above.slice(0, 3).map(([k, v]) => `${label(k)} (above ${name(tgt.key)}) held CPU ${ownerCpu} for ${ms(v)} ms, so neither could run`)],
            window: [s.t0, s.t1], threads: [tgt.key, ownerKey, ...above.slice(0, 3).map(([k]) => k)],
          });
          continue;
        }
        const intruders = [...intr.entries()]
          .filter(([k]) => prio(k) == null || owner.prio == null || (prio(k) > owner.prio && (tgt.prio == null || prio(k) < tgt.prio)))
          .sort((x, y) => y[1] - x[1]);
        const intrNs = intruders.reduce((acc, [, v]) => acc + v, 0);
        const inverted = (owner.prio == null || tgt.prio == null || owner.prio < tgt.prio) && intrNs > dur * 0.3 && (ownerSt.READY || 0) > dur * 0.3;
        if (inverted) {
          causes.push({
            kind: 'priority_inversion', ns: dur, epKey: `pi:${s.t0}`,
            target: name(tgt.key), targetPrio: tgt.prio, owner: name(ownerKey), ownerPrio: owner.prio,
            intruders: intruders.slice(0, 3).map(([k]) => name(k)),
            intruderPrios: intruders.slice(0, 3).map(([k]) => prio(k)),
            evidence: [
              `${at(s.t0)}  ${label(tgt.key)} blocked on a mutex owned by ${label(ownerKey)}`,
              `${label(ownerKey)} was preempted (READY) for ${ms(ownerSt.READY || 0)} ms while holding it`,
              ...intruders.slice(0, 3).map(([k, v]) => `${label(k)} ran ${ms(v)} ms on CPU ${ownerCpu} during the block`),
              `${at(s.t1)}  ${name(tgt.key)} got the mutex after ${ms(dur)} ms (deadline ${us(deadlineNs)} us)`,
            ],
            window: [s.t0, s.t1],
            threads: [tgt.key, ownerKey, ...intruders.slice(0, 3).map(([k]) => k)],
          });
        } else {
          causes.push({
            kind: 'long_blocking', ns: dur, epKey: `blk:${s.t0}`, resource: 'a mutex',
            target: name(tgt.key), owner: name(ownerKey), blockedMs: ms(dur),
            evidence: [
              `${at(s.t0)}  ${label(tgt.key)} blocked on a mutex owned by ${label(ownerKey)}`,
              `${name(ownerKey)} ran ${ms(ownerSt.RUNNING || 0)} ms of its critical section before unlocking`,
              `${at(s.t1)}  ${name(tgt.key)} resumed after ${ms(dur)} ms`,
            ],
            window: [s.t0, s.t1], threads: [tgt.key, ownerKey],
          });
        }
      } else {
        causes.push({
          kind: 'long_blocking', ns: dur, epKey: `blk:${s.t0}`, resource: s.s.toLowerCase(),
          target: name(tgt.key), owner: ownerKey ? name(ownerKey) : null, blockedMs: ms(dur),
          evidence: [`${at(s.t0)}  ${label(tgt.key)} was ${s.s}-blocked for ${ms(dur)} ms`],
          window: [s.t0, s.t1], threads: [tgt.key, ...(ownerKey ? [ownerKey] : [])],
        });
      }
    }

    // 2. CPU starvation: ready but someone else had the CPU.
    const readyNs = st.READY || 0;
    if (readyNs > deadlineNs * 0.3) {
      const who = new Map();
      for (const s of tgt.segs) {
        if (s.s !== 'READY' || s.t1 <= a || s.t0 >= b) continue;
        for (const [k, v] of runnersOn(model, tCpu, Math.max(a, s.t0), Math.min(b, s.t1), new Set([tgt.key])))
          who.set(k, (who.get(k) || 0) + v);
      }
      const hogs = [...who.entries()].sort((x, y) => y[1] - x[1]).slice(0, 3);
      if (hogs.length) {
        causes.push({
          kind: 'cpu_starvation', ns: readyNs, epKey: `st:${hogs.map((h) => h[0]).join(',')}:${Math.floor(a / 1e8)}`,
          target: name(tgt.key), targetPrio: tgt.prio, hogs: hogs.map(([k]) => name(k)),
          maxHogPrio: Math.max(...hogs.map(([k]) => prio(k) || 0)),
          evidence: [`${label(tgt.key)} was READY for ${ms(readyNs)} ms of the cycle`,
            ...hogs.map(([k, v]) => `${label(k)} held CPU ${tCpu} for ${ms(v)} ms`)],
          window: [a, b], threads: [tgt.key, ...hogs.map(([k]) => k)],
        });
      }
    }

    // 3. Interrupts on the deadline thread's CPU.
    const irqList = (model.irqs.get(tCpu) || []).filter((q) => q.t1 > a && q.t0 < b);
    const irqNs = irqList.reduce((acc, q) => acc + clip(q, a, b), 0);
    if (irqNs > deadlineNs * 0.25 || irqList.length > 200) {
      const byVec = {};
      for (const q of irqList) byVec[q.vec] = (byVec[q.vec] || 0) + 1;
      const vectors = Object.keys(byVec).sort((x, y) => byVec[y] - byVec[x]).slice(0, 3);
      causes.push({
        kind: 'interrupt_storm', ns: irqNs, epKey: `irq:${vectors.join(',')}:${Math.floor(a / 1e8)}`,
        cpu: tCpu, vectors, irqCount: irqList.length, irqMs: ms(irqNs),
        evidence: [`${irqList.length} interrupts (${vectors.map((v) => `IRQ ${v} x${byVec[v]}`).join(', ')}) took ${ms(irqNs)} ms on CPU ${tCpu}`],
        window: [a, b], threads: [tgt.key],
      });
    }

    // 4. Late release with nothing else to blame.
    const latNs = c.wake - c.release;
    const recvNs = (st.RECEIVE || 0) + (st.NANOSLEEP || 0);
    if (latNs > deadlineNs * 0.5 && recvNs > latNs * 0.6) {
      causes.push({
        kind: 'late_release', ns: recvNs, epKey: `lr:${Math.floor(a / 1e8)}`, target: name(tgt.key), latencyUs: us(latNs),
        evidence: [`${name(tgt.key)} should have started at ${at(c.release)} but started at ${at(c.wake)}`],
        window: [a, b], threads: [tgt.key],
      });
    }

    // 5. Its own work.
    if ((st.RUNNING || 0) > deadlineNs * 0.6 || !causes.length) {
      causes.push({
        kind: 'execution_overrun', ns: st.RUNNING || 0, epKey: `ov:${c.seq}`, target: name(tgt.key),
        runUs: us(st.RUNNING || 0), deadlineUs: us(deadlineNs),
        evidence: [`${name(tgt.key)} was RUNNING for ${us(st.RUNNING || 0)} us of a ${us(deadlineNs)} us deadline`],
        window: [a, b], threads: [tgt.key],
      });
    }

    causes.sort((x, y) => y.ns - x.ns);
    const primary = causes[0];
    perMiss.push({ seq: c.seq, release: a, done: b, responseUs: us(b - a), cause: primary.kind, epKey: primary.epKey });
    const ep = episodes.get(primary.epKey);
    if (ep) { ep.misses.push(c.seq); ep.worstUs = Math.max(ep.worstUs, us(b - a)); }
    else episodes.set(primary.epKey, { ...primary, misses: [c.seq], worstUs: us(b - a), missWindow: [a, b] });
  }

  // Group episodes into findings by cause + the threads involved.
  const groups = new Map();
  for (const ep of episodes.values()) {
    const gk = `${ep.kind}|${ep.owner || ''}|${(ep.intruders || ep.hogs || ep.vectors || [])[0] || ''}`; // group by the main culprit
    let g = groups.get(gk);
    if (!g) {
      g = { id: `f${groups.size + 1}`, kind: ep.kind, title: TITLES[ep.kind], episodes: 0, misses: 0, worstUs: 0,
        blockedNs: 0, example: ep, fix: FIX[ep.kind](ep), threads: ep.threads.map((k) => ({ key: k, name: name(k), prio: prio(k) })) };
      groups.set(gk, g);
    }
    g.episodes++;
    g.misses += ep.misses.length;
    g.blockedNs += ep.ns;
    if (ep.worstUs > g.worstUs) { g.worstUs = ep.worstUs; g.example = ep; }
  }
  const findings = [...groups.values()].sort((x, y) => y.misses - x.misses).map((g) => ({
    id: g.id, kind: g.kind, title: g.title, misses: g.misses, episodes: g.episodes, worstUs: g.worstUs,
    share: misses.length ? g.misses / misses.length : 0,
    evidence: g.example.evidence, window: g.example.window, missWindow: g.example.missWindow,
    threads: g.threads, fix: g.fix, details: stripDetails(g.example),
  }));

  let summary;
  if (!misses.length) summary = 'No deadline misses in the captured trace window.';
  else if (findings.length) {
    const f = findings[0];
    summary = `${f.title} caused ${f.misses} of ${misses.length} missed deadlines in the trace (${Math.round(f.share * 100)}%).`;
  } else summary = `${misses.length} misses could not be attributed.`;

  return { findings, perMiss, summary, missesInTrace: misses.length, deadlineNs, targetKey: model.targetKey, targetCpu: tCpu };
}

function stripDetails(ep) {
  const out = {};
  for (const k of ['target', 'targetPrio', 'owner', 'ownerPrio', 'intruders', 'intruderPrios', 'hogs', 'resource', 'vectors', 'irqCount', 'cpu', 'latencyUs', 'runUs'])
    if (ep[k] !== undefined) out[k] = ep[k];
  return out;
}

module.exports = { diagnose, TITLES };
