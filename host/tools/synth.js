#!/usr/bin/env node
// SYNTHETIC test fixture generator - NOT a real QNX capture.
// Simulates armctl's three threads on one CPU (1 us steps) and writes files in the
// same formats deadline-agent produces (traceprinter text, cycles.csv, meta.json),
// so the parser and diagnosis engine can be unit-tested without a QNX target.
//   node tools/synth.js <outdir> [inversion|longcs|starve|overrun|healthy|pi-on|pi-off] [seconds]
'use strict';
const fs = require('fs');
const path = require('path');

const SCENARIOS = {
  inversion: { pi: false },
  longcs: { pi: true, csUs: 1500, loggerMs: 6000 },
  starve: { pi: true, hogPrio: 60, hogUs: 3000, hogMs: 30000 },
  overrun: { pi: true, workUs: 1300, csUs: 50 },
  healthy: { pi: true },
};

function simulate(opts) {
  const o = { pi: false, seconds: 3, seed: 7, csUs: 400, loggerMs: 3000, hogPrio: 30, hogUs: 4000, hogMs: 20000, workUs: 120, ...(SCENARIOS[opts.scenario] || {}), ...opts };
  if (opts.scenario && SCENARIOS[opts.scenario] && SCENARIOS[opts.scenario].pi !== undefined) o.pi = SCENARIOS[opts.scenario].pi;
  const { pi, seconds, seed } = o;
  const scen = o.scenario || (pi ? 'pi-on' : 'pi-off');
  const CPS = 2_400_000_000, BOOT_NS = 5_000_000_000, PID = 4100;
  let rnd = seed;
  const rand = () => ((rnd = (rnd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const th = {
    ctl: { tid: 3, prio: 50, st: 'RECEIVE', work: 0, pulses: 0, seq: 0, wantLock: false, holds: false },
    hog: { tid: 2, prio: o.hogPrio, st: 'NANOSLEEP', work: 0, wakeAt: 20000 + Math.floor(rand() * 5000) },
    logger: { tid: 1, prio: 10, st: 'NANOSLEEP', work: 0, wakeAt: 1500, holds: false },
    idle: { tid: 1, pid: 1, prio: 0, st: 'READY' },
  };
  const lines = [];
  const cycles = [];
  let owner = null; // 'ctl' | 'logger'
  let running = null;
  const T = (t) => (Math.round(t * (CPS / 1e6)) >>> 0).toString(16).padStart(8, '0');
  const emit = (t, s) => lines.push(`t:0x${T(t)} CPU:00 ${s}`);
  const setSt = (t, n, st) => {
    const x = th[n];
    if (x.st === st) return;
    x.st = st;
    emit(t, `THREAD  :TH${st.padEnd(13)} pid:${x.pid || PID} tid:${x.tid} priority:${eff(n)} policy:1`);
  };
  const eff = (n) => (pi && n === 'logger' && owner === 'logger' && th.ctl.st === 'MUTEX' ? 50 : th[n].prio);
  const user = (t, code, d0, d1) => emit(t, `USREVENT:EVENT:${code}, d0:0x${(d0 >>> 0).toString(16).padStart(8, '0')} d1:0x${(d1 >>> 0).toString(16).padStart(8, '0')}`);
  const userS = (t, code, s) => emit(t, `USREVENT:EVENT:${code} STR:"${s}"`);
  const endUs = seconds * 1e6;
  let cycStart = 0, cycRelease = 0;
  for (const [n, x] of Object.entries(th)) if (n !== 'idle') userS(0, 403, `thread tid=${x.tid} prio=${x.prio} name=${n} target=${n === 'ctl' ? 1 : 0}`);
  for (let t = 0; t < endUs; t++) {
    if (t % 1000 === 0 && t > 0) {
      emit(t, 'INT_ENTR:0x00000000 (0)       IP:0xffff800000012345');
      emit(t + 0.002, 'INT_EXIT:0x00000000 (0)');
      th.ctl.pulses++;
      if (th.ctl.st === 'RECEIVE') setSt(t, 'ctl', 'READY');
    }
    if (th.hog.st === 'NANOSLEEP' && t >= th.hog.wakeAt) { th.hog.work = o.hogUs; setSt(t, 'hog', 'READY'); }
    if (th.logger.st === 'NANOSLEEP' && t >= th.logger.wakeAt) { th.logger.work = o.csUs; setSt(t, 'logger', 'READY'); }
    // pick highest effective priority among READY/RUNNING
    const cand = ['ctl', 'hog', 'logger'].filter((n) => th[n].st === 'READY' || th[n].st === 'RUNNING');
    cand.sort((a, b) => eff(b) - eff(a));
    const next = cand[0] || 'idle';
    if (next !== running) {
      if (running && th[running].st === 'RUNNING') setSt(t, running, 'READY');
      setSt(t, next, 'RUNNING');
      running = next;
    }
    const x = th[running];
    if (running === 'ctl') {
      if (!x.holds) {
        if (x.work === 0) { // start of a cycle
          x.pulses--; cycStart = t; cycRelease = x.seq * 1000 + 1000;
          user(t, 400, x.seq, Math.max(0, t - cycRelease));
          x.work = o.workUs;
        }
        if (owner && owner !== 'ctl') { setSt(t, 'ctl', 'MUTEX'); running = null; continue; }
        owner = 'ctl'; x.holds = true; user(t, 404, x.tid, 1);
      }
      if (--x.work === 0) {
        user(t + 1, 405, x.tid, 1); owner = null; x.holds = false;
        const resp = t + 1 - cycRelease;
        user(t + 1, 401, x.seq, resp);
        if (resp > 1000) userS(t + 1, 402, `miss seq=${x.seq} resp_us=${resp} lat_us=${cycStart - cycRelease} deadline_us=1000`);
        cycles.push([x.seq, BOOT_NS + cycRelease * 1000, BOOT_NS + cycStart * 1000, BOOT_NS + (t + 1) * 1000]);
        x.seq++;
        setSt(t + 1, 'ctl', x.pulses > 0 ? 'READY' : 'RECEIVE');
        running = null;
      }
    } else if (running === 'logger') {
      if (!x.holds) { owner = 'logger'; x.holds = true; user(t, 404, x.tid, 1); }
      if (--x.work === 0) {
        user(t + 1, 405, x.tid, 1); owner = null; x.holds = false;
        if (th.ctl.st === 'MUTEX') setSt(t + 1, 'ctl', 'READY');
        x.wakeAt = t + o.loggerMs - 200 + Math.floor(rand() * 400); setSt(t + 1, 'logger', 'NANOSLEEP'); running = null;
      }
    } else if (running === 'hog') {
      if (--x.work === 0) { x.wakeAt = t + o.hogMs - 2000 + Math.floor(rand() * 4000); setSt(t + 1, 'hog', 'NANOSLEEP'); running = null; }
    }
  }
  const header = [
    'TRACEPRINTER version 1.02',
    ' -- HEADER FILE INFORMATION -- ',
    '       TRACE_FILE_NAME:: SYNTHETIC (tools/synth.js) - not a real QNX capture',
    `  TRACE_CYCLES_PER_SEC:: ${CPS}`,
    '            TRACE_SYSNAME:: QNX (simulated)',
    ' -- KERNEL EVENTS -- ',
    't:0x00000000 CPU:00 CONTROL :TIME msb:0x00000001, lsb(offset):0x00000000',
    't:0x00000000 CPU:00 PROCESS :PROCCREATE_NAME',
    '                      ppid:1',
    `                       pid:${PID}`,
    '                      name:/data/home/root/deadline/armctl',
  ];
  const meta = {
    format: 'deadline-run/1', label: `synthetic-${scen}`, synthetic: true,
    task: 'armctl', scenario: scen, pid: PID, period_us: 1000, deadline_us: 1000, pi_enabled: pi,
    cycles_per_sec: CPS, target_tid: 3, cycles: cycles.length, misses: cycles.filter((c) => c[3] - c[1] > 1e6).length,
    os: { sysname: 'QNX', release: '8.0.0', machine: 'x86_64 (simulated)' }, command: o.scenario ? `armctl -x ${o.scenario}` : `armctl ${pi ? '-i' : '-n'}`,
    threads: [{ tid: 3, prio: 50, name: 'ctl', target: true }, { tid: 2, prio: o.hogPrio, name: 'hog', target: false }, { tid: 1, prio: 10, name: 'logger', target: false }],
  };
  return {
    trace: header.concat(lines).join('\n') + '\n',
    csv: 'seq,release_ns,wake_ns,done_ns,miss\n' + cycles.map((c) => `${c.join(',')},${c[3] - c[1] > 1e6 ? 1 : 0}`).join('\n') + '\n',
    meta,
  };
}

if (require.main === module) {
  const out = process.argv[2] || 'fixtures/synthetic-pi-off';
  const arg = process.argv[3] || 'pi-off';
  const r = SCENARIOS[arg] ? simulate({ scenario: arg, seconds: +(process.argv[4] || 3) }) : simulate({ pi: arg === 'pi-on', seconds: +(process.argv[4] || 3) });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'trace.txt'), r.trace);
  fs.writeFileSync(path.join(out, 'cycles.csv'), r.csv);
  fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify(r.meta, null, 2));
  console.log(`${out}: ${r.meta.cycles} cycles, ${r.meta.misses} misses (synthetic)`);
}
module.exports = { simulate, SCENARIOS };
