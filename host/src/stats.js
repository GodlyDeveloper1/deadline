'use strict';
// Timing statistics for a run: response time (release -> done) and wake latency
// (release -> start, i.e. jitter), in microseconds.

function parseCycles(csv) {
  const out = [];
  const lines = csv.trim().split(/\r?\n/);
  const head = lines.shift().split(',');
  const ix = (k) => head.indexOf(k);
  const iSeq = ix('seq'), iR = ix('release_ns'), iW = ix('wake_ns'), iD = ix('done_ns');
  for (const l of lines) {
    const p = l.split(',');
    if (p.length < 4) continue;
    // Keep ns as Number: monotonic ns since boot fit in 2^53 for ~104 days of uptime.
    out.push({ seq: +p[iSeq], release: +p[iR], wake: +p[iW], done: +p[iD] });
  }
  return out;
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i];
}

function histogram(values, binUs, maxUs) {
  const n = Math.ceil(maxUs / binUs);
  const bins = new Array(n + 1).fill(0);
  for (const v of values) bins[Math.min(n, Math.floor(v / binUs))]++;
  return { binUs, bins, overflowFromUs: n * binUs };
}

function computeStats(cycles, deadlineUs) {
  const resp = cycles.map((c) => (c.done - c.release) / 1000);
  const lat = cycles.map((c) => Math.max(0, (c.wake - c.release) / 1000));
  const rs = [...resp].sort((a, b) => a - b);
  const ls = [...lat].sort((a, b) => a - b);
  const misses = resp.filter((r) => r > deadlineUs).length;
  const maxUs = Math.max(deadlineUs * 2, Math.min(pct(rs, 1), deadlineUs * 8));
  const r2 = (x) => Math.round(x * 10) / 10;
  return {
    cycles: cycles.length,
    misses,
    missRate: cycles.length ? misses / cycles.length : 0,
    deadlineUs,
    response: { p50: r2(pct(rs, 0.5)), p90: r2(pct(rs, 0.9)), p99: r2(pct(rs, 0.99)), p999: r2(pct(rs, 0.999)), max: r2(pct(rs, 1)), min: r2(rs[0] || 0) },
    jitter: { p50: r2(pct(ls, 0.5)), p99: r2(pct(ls, 0.99)), p999: r2(pct(ls, 0.999)), max: r2(pct(ls, 1)) },
    histResponse: histogram(resp, Math.max(5, Math.round(maxUs / 120)), maxUs),
    histJitter: histogram(lat, 5, Math.max(200, Math.min(pct(ls, 1), 2000))),
    // Downsampled series for the strip chart (max ~4000 points, keeps the worst per bucket).
    series: downsample(resp, 4000),
  };
}

function downsample(arr, n) {
  if (arr.length <= n) return arr.map((v) => Math.round(v));
  const step = arr.length / n;
  const out = [];
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = Math.floor(i * step); j < Math.floor((i + 1) * step); j++) if (arr[j] > m) m = arr[j];
    out.push(Math.round(m));
  }
  return out;
}

module.exports = { parseCycles, computeStats, pct };
