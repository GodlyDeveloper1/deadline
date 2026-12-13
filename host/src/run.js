'use strict';
// Loads a captured run directory (meta.json, cycles.csv, trace.txt) and analyses it.
const { parseTraceprinter } = require('./traceparse');
const { parseCycles, computeStats } = require('./stats');
const { buildModel } = require('./model');
const { diagnose } = require('./diagnose');

const cache = new Map();


// Pure analysis of one run's files (works in Node and in the browser).
function analyzeFiles({ meta: metaText, cycles: csv, trace: txt }, id, dir) {
  const meta = typeof metaText === 'string' ? JSON.parse(metaText || '{}') : (metaText || {});
  const cycles = csv ? parseCycles(csv) : [];
  const trace = txt ? parseTraceprinter(txt, { cyclesPerSec: meta.cycles_per_sec }) : null;
  const model = buildModel({ meta, cycles, trace });
  const deadlineUs = meta.deadline_us || meta.period_us || 1000;
  const stats = computeStats(cycles.length ? cycles : model.alignedCycles, deadlineUs);
  const diagnosis = trace ? diagnose(model) : { findings: [], perMiss: [], summary: 'No kernel trace in this run (timing only).', missesInTrace: 0 };
  return {
    id, dir, meta, stats, diagnosis, model, events: trace ? trace.events : [],
    trace: trace ? { events: trace.events.length, cps: trace.cps, warnings: trace.warnings, durationNs: model.tEnd, aligned: model.alignedCycles.length, alignSamples: model.alignSamples } : null,
  };
}

function loadRun(dir) {
  const fs = require('fs');
  const path = require('path');
  const readIf = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
  const st = fs.statSync(dir);
  const hit = cache.get(dir);
  if (hit && hit.mtime === st.mtimeMs) return hit.run;
  const run = analyzeFiles({ meta: readIf(path.join(dir, 'meta.json')), cycles: readIf(path.join(dir, 'cycles.csv')), trace: readIf(path.join(dir, 'trace.txt')) }, path.basename(dir), dir);
  cache.set(dir, { mtime: st.mtimeMs, run });
  return run;
}

// JSON-safe summary for the API, CLI and MCP server.
function summarize(run) {
  const { meta, stats, diagnosis, trace } = run;
  return {
    id: run.id, label: meta.label || run.id, synthetic: !!meta.synthetic, task: meta.task, scenario: meta.scenario,
    piEnabled: meta.pi_enabled, periodUs: meta.period_us, deadlineUs: stats.deadlineUs, os: meta.os, command: meta.command,
    threads: meta.threads || [], stats, trace,
    diagnosis: { summary: diagnosis.summary, missesInTrace: diagnosis.missesInTrace, findings: diagnosis.findings, targetKey: diagnosis.targetKey, targetCpu: diagnosis.targetCpu },
  };
}

// Timeline slice for the UI: lanes for CPUs and the most relevant threads.
function timeline(run, from, to, maxSegs = 30000) {
  const m = run.model;
  const t0 = Number.isFinite(from) ? from : 0;
  const t1 = Number.isFinite(to) ? to : m.tEnd;
  const minDur = (t1 - t0) / 4000; // drop sub-pixel segments on wide views
  const rel = new Set([m.targetKey]);
  for (const f of run.diagnosis.findings) for (const th of f.threads) rel.add(th.key);
  const ths = [...m.threads.values()].filter((t) => t.segs.length && t.name !== 'idle')
    .sort((a, b) => (rel.has(b.key) - rel.has(a.key)) || (b.runNs - a.runNs)).slice(0, 12);
  const pick = (segs, map) => {
    const out = [];
    for (const s of segs) {
      if (s.t1 < t0) continue;
      if (s.t0 > t1) break;
      if (s.t1 - s.t0 < minDur && s.s !== 'MUTEX') continue;
      out.push(map(s));
    }
    return out;
  };
  let budget = maxSegs;
  const lanes = ths.map((t) => {
    const segs = pick(t.segs, (s) => [Math.round(s.t0), Math.round(s.t1), s.s]).slice(0, Math.max(100, budget / ths.length));
    budget -= segs.length;
    return { key: t.key, name: t.name, prio: t.prio, proc: t.proc, target: t.key === m.targetKey, relevant: rel.has(t.key), segs };
  });
  const cpus = m.cpus.map((c) => ({
    cpu: c,
    run: pick(m.cpuRun.get(c) || [], (s) => [Math.round(s.t0), Math.round(s.t1), s.key]),
    irq: pick(m.irqs.get(c) || [], (s) => [Math.round(s.t0), Math.round(s.t1), s.vec]),
  }));
  const misses = run.diagnosis.perMiss.filter((x) => x.done >= t0 && x.release <= t1)
    .map((x) => [Math.round(x.release), Math.round(x.done), x.seq, x.cause]);
  return { from: t0, to: t1, tEnd: m.tEnd, lanes, cpus, misses };
}

// Kernel events in [a, b] (trace ns) as readable lines, for the AI prompt and the UI.
function excerpt(run, a, b, max = 120) {
  const out = [];
  const name = (pid, tid) => { const t = run.model.threads.get(`${pid}:${tid}`); return t ? t.name : `${pid}/${tid}`; };
  for (const e of run.events) {
    if (e.t < a) continue;
    if (e.t > b || out.length >= max) break;
    let who = '';
    if (e.f.pid !== undefined && e.f.tid !== undefined) who = ` ${name(+e.f.pid, +e.f.tid)}`;
    let extra = '';
    if (e.ev === 'USER') extra = ` code ${e.f.code}${e.f.str ? ' "' + e.f.str + '"' : ` d0=${e.f.d0} d1=${e.f.d1}`}`;
    else if (e.f.vector !== undefined) extra = ` vector ${e.f.vector}`;
    out.push(`+${(e.t / 1e6).toFixed(3)} ms CPU${e.cpu} ${e.cls}:${e.ev}${who}${extra}`);
  }
  return out.join('\n');
}

module.exports = { loadRun, analyzeFiles, summarize, timeline, excerpt };
