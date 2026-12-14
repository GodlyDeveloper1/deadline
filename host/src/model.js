'use strict';
// Builds a scheduling model from parsed QNX kernel events: per-thread state
// segments, per-CPU "who was running" segments, interrupt intervals, user events,
// and the workload's cycles aligned onto the trace clock.
const { num } = require('./traceparse');

const DL = { CYCLE_START: 400, CYCLE_END: 401, MISS: 402, THREAD: 403, LOCK: 404, UNLOCK: 405 };
const BLOCKED = new Set(['MUTEX', 'SEM', 'CONDVAR', 'SEND', 'REPLY', 'JOIN', 'INTR', 'WAITPAGE',
  'STACK', 'WAITTHREAD', 'NET_SEND', 'NET_REPLY', 'SIGSUSPEND', 'SIGWAITINFO', 'WAITCTX', 'RWLOCK']);

function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

function buildModel({ meta = {}, cycles = [], trace }) {
  const threads = new Map(); // key "pid:tid"
  const procNames = new Map();
  const cpuRun = new Map();  // cpu -> [{t0,t1,key}]
  const cpuCur = new Map();  // cpu -> open seg
  const irqs = new Map();    // cpu -> [{t0,t1,vec}]
  const irqOpen = new Map();
  const users = [];
  const events = trace ? trace.events : [];
  const lastOnCpu = new Map(); // per-CPU last event time: each CPU's ring buffer ends at a different time
  const tEnd = events.length ? events[events.length - 1].t : 0;

  const metaThreads = new Map();
  for (const th of meta.threads || []) metaThreads.set(`${meta.pid}:${th.tid}`, th);

  const T = (pid, tid) => {
    const key = `${pid}:${tid}`;
    let th = threads.get(key);
    if (!th) {
      const mt = metaThreads.get(key);
      th = { key, pid, tid, name: mt ? mt.name : null, prio: mt ? mt.prio : null, segs: [], cur: null };
      threads.set(key, th);
    }
    return th;
  };

  const closeCpu = (cpu, t) => {
    const c = cpuCur.get(cpu);
    if (c) { c.t1 = t; cpuCur.delete(cpu); }
  };

  for (const e of events) {
    const f = e.f;
    lastOnCpu.set(e.cpu, e.t);
    if (f.name && f.pid !== undefined) {
      const pid = num(f.pid);
      if (f.tid !== undefined) { const th = T(pid, num(f.tid)); if (!th.name) th.name = f.name; }
      else procNames.set(pid, f.name.split('/').pop());
    }
    if (e.cls === 'THREAD' && e.ev.startsWith('TH') && f.pid !== undefined && f.tid !== undefined) {
      const th = T(num(f.pid), num(f.tid));
      const p = num(f.priority ?? f.prio);
      if (p !== undefined && th.prio == null) th.prio = p;
      const state = e.ev.slice(2);
      if (th.cur) {
        th.cur.t1 = e.t;
        th.cur.endCpu = e.cpu;
        if (th.cur.s === 'RUNNING') {
          const c = cpuCur.get(th.cur.cpu);
          if (c && c.key === th.key) closeCpu(th.cur.cpu, e.t);
        }
      }
      if (state === 'CREATE' || state === 'DEAD' || state === 'DESTROY') { th.cur = null; continue; }
      const seg = { t0: e.t, t1: tEnd, s: state, cpu: e.cpu };
      th.segs.push(seg);
      th.cur = seg;
      if (state === 'RUNNING') {
        closeCpu(e.cpu, e.t);
        const prev = cpuRun.get(e.cpu) || [];
        const cs = { t0: e.t, t1: tEnd, key: th.key };
        prev.push(cs);
        cpuRun.set(e.cpu, prev);
        cpuCur.set(e.cpu, cs);
      }
    } else if (e.cls === 'INT_ENTR') {
      irqOpen.set(e.cpu, { t0: e.t, vec: f.vector });
    } else if (e.cls === 'INT_EXIT') {
      const o = irqOpen.get(e.cpu);
      if (o) {
        const a = irqs.get(e.cpu) || [];
        a.push({ t0: o.t0, t1: e.t, vec: o.vec ?? f.vector });
        irqs.set(e.cpu, a);
        irqOpen.delete(e.cpu);
      }
    } else if (e.cls === 'INTERRUPT' && /^INT_(DELIVER|ENTR)/.test(e.ev)) {
      const a = irqs.get(e.cpu) || [];
      a.push({ t0: e.t, t1: e.t + 2000, vec: f.vector }); // delivery instant; duration not traced
      irqs.set(e.cpu, a);
    } else if (e.ev === 'USER') {
      const c = cpuCur.get(e.cpu);
      users.push({ t: e.t, cpu: e.cpu, code: f.code, d0: num(f.d0), d1: num(f.d1), str: f.str, key: c ? c.key : null });
    }
  }

  // Names/priorities announced by the probe (DL_EV_THREAD strings) fill gaps.
  for (const u of users) {
    if (u.code === DL.THREAD && u.str) {
      const m = u.str.match(/tid=(\d+) prio=(\d+) name=(\S+)/);
      if (m && u.key) {
        const pid = u.key.split(':')[0];
        const th = T(+pid, +m[1]);
        th.name = th.name || m[3];
        if (th.prio == null) th.prio = +m[2];
      }
    }
  }
  for (const th of threads.values()) {
    if (!th.name) th.name = th.pid === 1 && th.prio === 0 ? 'idle' : `${procNames.get(th.pid) || 'pid ' + th.pid}/${th.tid}`;
    th.proc = procNames.get(th.pid) || null;
    th.runNs = th.segs.filter((s) => s.s === 'RUNNING').reduce((a, s) => a + (s.t1 - s.t0), 0);
    delete th.cur;
  }

  // Target thread: from meta, else the thread that emits the cycle-end user events.
  let targetKey = meta.pid !== undefined && meta.target_tid ? `${meta.pid}:${meta.target_tid}` : null;
  if (!targetKey || !threads.has(targetKey)) {
    const counts = {};
    for (const u of users) if (u.code === DL.CYCLE_END && u.key) counts[u.key] = (counts[u.key] || 0) + 1;
    targetKey = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || targetKey;
  }

  // Align cycles (CLOCK_MONOTONIC ns) to trace time using cycle-end user events.
  let cyc = cycles;
  if (!cyc.length) {
    // No cycles.csv: rebuild cycles from the trace's own user events.
    const starts = new Map();
    for (const u of users) if (u.code === DL.CYCLE_START) starts.set(u.d0, u);
    cyc = users.filter((u) => u.code === DL.CYCLE_END).map((u) => {
      const s = starts.get(u.d0);
      const done = u.t;
      const release = done - u.d1 * 1000;
      return { seq: u.d0, release, wake: s ? s.t : release, done, inTrace: true };
    });
  }
  const offsets = [];
  const bySeq = new Map();
  for (const c of cyc) bySeq.set(c.seq % 4294967296, c);
  for (const u of users) {
    if (u.code !== DL.CYCLE_END) continue;
    const c = bySeq.get(u.d0);
    if (c && !c.inTrace) offsets.push(u.t - c.done);
  }
  const offset = median(offsets);
  // The trace covers what every CPU's buffer covers; beyond that, absence of events means nothing.
  const coverEnd = lastOnCpu.size ? Math.min(...lastOnCpu.values()) : tEnd;
  const aligned = [];
  for (const c of cyc) {
    if (c.inTrace) { aligned.push({ ...c }); continue; }
    if (offset === null) continue;
    const a = { seq: c.seq, release: c.release + offset, wake: c.wake + offset, done: c.done + offset };
    if (a.release >= 0 && a.done <= coverEnd) aligned.push(a);
  }

  return {
    meta, threads, cpuRun, irqs, users, targetKey, tEnd,
    cpus: [...new Set([...cpuRun.keys(), ...irqs.keys()])].sort((a, b) => a - b),
    alignedCycles: aligned, alignOffsetNs: offset, alignSamples: offsets.length, coverEnd,
  };
}

// Helpers used by the diagnosis engine.
function clip(seg, a, b) { return Math.max(0, Math.min(seg.t1, b) - Math.max(seg.t0, a)); }

function timeByState(th, a, b) {
  const out = {};
  for (const s of th.segs) {
    if (s.t1 <= a) continue;
    if (s.t0 >= b) break;
    out[s.s] = (out[s.s] || 0) + clip(s, a, b);
  }
  return out;
}

function runnersOn(model, cpu, a, b, exclude = new Set()) {
  const out = new Map();
  for (const s of model.cpuRun.get(cpu) || []) {
    if (s.t1 <= a) continue;
    if (s.t0 >= b) break;
    if (exclude.has(s.key)) continue;
    out.set(s.key, (out.get(s.key) || 0) + clip(s, a, b));
  }
  return out;
}

function runningAt(model, cpu, t) {
  const a = model.cpuRun.get(cpu) || [];
  let lo = 0, hi = a.length - 1, best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid].t0 <= t) { best = a[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return best && best.t1 >= t ? best.key : best ? best.key : null;
}

module.exports = { buildModel, timeByState, runnersOn, runningAt, clip, BLOCKED, DL };
