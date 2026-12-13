'use strict';
// Self-contained timing report (HTML; print to PDF from any browser) for safety and
// certification evidence: environment, budgets and verdicts, distributions,
// diagnosed causes with evidence, and the data provenance of each run.
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function histSvg(runs, w = 640, h = 180) {
  const max = Math.max(...runs.map((r) => r.stats.deadlineUs * 2), ...runs.map((r) => Math.min(r.stats.response.max, r.stats.deadlineUs * 6)));
  const bins = 60, bw = max / bins;
  const counts = runs.map((r) => {
    const c = new Array(bins).fill(0);
    const hb = r.stats.histResponse;
    hb.bins.forEach((n, i) => { const v = i * hb.binUs; c[Math.min(bins - 1, Math.floor(v / bw))] += n; });
    return c.map((n) => (n ? Math.log10(n + 1) : 0));
  });
  const top = Math.max(1, ...counts.flat());
  const colors = ['#E8261C', '#1C49E8'];
  const dl = runs[0].stats.deadlineUs;
  let svg = `<svg viewBox="0 0 ${w} ${h + 30}" width="100%" xmlns="http://www.w3.org/2000/svg" font-family="monospace" font-size="10">`;
  counts.forEach((c, k) => {
    c.forEach((v, i) => {
      if (!v) return;
      const x = (i / bins) * w, bh = (v / top) * h;
      svg += `<rect x="${x.toFixed(1)}" y="${(h - bh).toFixed(1)}" width="${(w / bins / runs.length - 1).toFixed(1)}" height="${bh.toFixed(1)}" fill="${colors[k]}" transform="translate(${(k * w) / bins / runs.length},0)"/>`;
    });
  });
  const dx = (dl / max) * w;
  svg += `<line x1="${dx}" x2="${dx}" y1="0" y2="${h}" stroke="#111" stroke-dasharray="3 3"/><text x="${dx + 4}" y="12">deadline ${dl} us</text>`;
  for (let i = 0; i <= 4; i++) svg += `<text x="${(i / 4) * w - (i === 4 ? 40 : 0)}" y="${h + 16}">${Math.round((i / 4) * max)} us</text>`;
  svg += `<line x1="0" x2="${w}" y1="${h}" y2="${h}" stroke="#111"/></svg>`;
  return svg;
}

function report(runs, opts = {}) {
  const now = new Date().toISOString();
  const r0 = runs[0];
  const rows = runs.map((r) => `<tr><td>${esc(r.label)}${r.synthetic ? ' <b>(synthetic)</b>' : ''}</td><td>${r.stats.cycles}</td><td>${r.stats.misses} (${(r.stats.missRate * 100).toFixed(2)}%)</td><td>${r.stats.response.p50}</td><td>${r.stats.response.p99}</td><td>${r.stats.response.max}</td><td>${r.stats.jitter.p99}</td></tr>`).join('');
  const verdicts = (opts.checks || []).map((c) => `<h3>${esc(c.label)}: <span class="${c.pass ? 'ok' : 'bad'}">${c.pass ? 'PASS' : 'FAIL'}</span></h3><table><tr><th>Budget</th><th>Actual</th><th>Limit</th><th>Result</th></tr>${c.results.map((x) => `<tr><td>${esc(x.name)}</td><td>${x.actual} ${x.unit}</td><td>${x.limit} ${x.unit}</td><td class="${x.pass ? 'ok' : 'bad'}">${x.pass ? 'pass' : 'fail'}</td></tr>`).join('')}</table>`).join('');
  const findings = runs.map((r) => `<h3>${esc(r.label)}</h3><p>${esc(r.diagnosis.summary)}</p>` + r.diagnosis.findings.map((f) => `<div class="f"><h4>${esc(f.title)} - ${f.misses} misses in ${f.episodes} episodes, worst ${f.worstUs} us</h4><pre>${esc(f.evidence.join('\n'))}</pre><p><b>Fix:</b> ${esc(f.fix.summary)}</p><pre>${esc(f.fix.code)}</pre></div>`).join('')).join('');
  const env = runs.map((r) => `<tr><td>${esc(r.label)}</td><td>${esc(r.os ? `${r.os.sysname} ${r.os.release} ${r.os.version || ''} ${r.os.machine || ''}` : '-')}</td><td><code>${esc(r.command)}</code></td><td>${r.periodUs} / ${r.deadlineUs} us</td><td>${r.piEnabled ? 'PTHREAD_PRIO_INHERIT' : 'PTHREAD_PRIO_NONE'}</td><td>${r.trace ? `${r.trace.events} events, ${(r.trace.durationNs / 1e6).toFixed(0)} ms, ${r.trace.aligned} cycles aligned` : 'none'}</td></tr>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Deadline timing report - ${esc(r0.task || '')}</title>
<style>
body{font:14px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#111;max-width:900px;margin:40px auto;padding:0 24px}
h1{font-size:28px;margin:0 0 4px}h2{border-top:2px solid #111;padding-top:12px;margin-top:36px;font-size:18px}
table{border-collapse:collapse;width:100%;font-size:12px;margin:8px 0}td,th{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left}
pre{background:#f4f4f1;padding:10px;font-size:11px;white-space:pre-wrap}.ok{color:#0a7a2f;font-weight:700}.bad{color:#E8261C;font-weight:700}
.f{border-left:3px solid #E8261C;padding-left:12px;margin:12px 0}.muted{color:#666}.legend span{display:inline-block;width:10px;height:10px;margin:0 6px 0 12px}
@media print{body{margin:0}h2{break-after:avoid}.f{break-inside:avoid}}
</style></head><body>
<p class="muted">DEADLINE TIMING REPORT</p><h1>${esc(r0.task || 'workload')} on ${esc(r0.os ? r0.os.sysname + ' ' + r0.os.release : 'QNX')}</h1>
<p class="muted">Generated ${now} by Deadline (Diaguren Labs). Source data: deadline-agent captures (cycles.csv, meta.json, traceprinter output).</p>
${verdicts ? `<h2>1. Verdict</h2>${verdicts}` : ''}
<h2>${verdicts ? 2 : 1}. Timing summary</h2>
<table><tr><th>Run</th><th>Cycles</th><th>Misses</th><th>p50 us</th><th>p99 us</th><th>Worst us</th><th>p99 jitter us</th></tr>${rows}</table>
<div class="legend">${runs.map((r, i) => `<span style="background:${['#E8261C', '#1C49E8'][i]}"></span>${esc(r.label)}`).join('')} (log scale)</div>
${histSvg(runs.slice(0, 2))}
<h2>${verdicts ? 3 : 2}. Diagnosed causes</h2>${findings}
<h2>${verdicts ? 4 : 3}. Environment and provenance</h2>
<table><tr><th>Run</th><th>OS (uname)</th><th>Command</th><th>Period / deadline</th><th>Mutex protocol</th><th>Kernel trace</th></tr>${env}</table>
<p class="muted">Response time = completion - scheduled release (CLOCK_MONOTONIC). Jitter = start - scheduled release. Traces captured with tracelogger in ring mode (wide events) and converted with traceprinter; cycles aligned to the trace through dlprobe user events.</p>
</body></html>`;
}

module.exports = { report };
