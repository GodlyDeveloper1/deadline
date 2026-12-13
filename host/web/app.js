'use strict';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const C = { ink: '#0C0C0B', ink2: '#151513', ink3: '#1F1F1C', line: '#2B2B27', bone: '#EFEBE0', mute: '#8F8B80', red: '#FF3B1F', blue: '#2F5BFF', yellow: '#FFD21F', grey: '#5A5850' };
const STATE = { RUNNING: C.blue, READY: C.yellow, MUTEX: C.red };
const IDLE = new Set(['RECEIVE', 'NANOSLEEP', 'SIGWAITINFO', 'SIGSUSPEND']);
const STATIC = !!window.DeadlineStatic;
const api = (p, o) => (STATIC ? window.DeadlineStatic.api(p, o) : fetch(p, o).then((r) => { if (!r.ok) throw new Error(r.statusText); return r.json(); }));
const fmtMs = (ns) => `${(ns / 1e6).toFixed(ns < 1e7 ? 3 : 1)} ms`;

let runs = [], cur = null, cmp = null, view = null, tl = null, tlReq = 0;

// ---------- runs
async function loadRuns(selectId) {
  runs = await api('/api/runs');
  const ul = $('#runs');
  ul.innerHTML = runs.map((r) => `<li data-id="${esc(r.id)}"><div class="l1"><span>${esc(r.label)}</span>${r.synthetic ? '<span class="pill">synthetic</span>' : r.piEnabled ? '<span class="pill">PI on</span>' : ''}</div>
    <div class="l2"><span class="${r.misses ? 'bad' : 'ok'}">${r.misses ?? '?'} misses</span><span>p99 ${r.p99 ?? '?'} µs</span></div></li>`).join('');
  ul.querySelectorAll('li').forEach((li) => li.onclick = () => select(li.dataset.id));
  $('#compare').innerHTML = '<option value="">—</option>' + runs.map((r) => `<option value="${esc(r.id)}">${esc(r.label)}</option>`).join('');
  $('#empty').hidden = runs.length > 0;
  const hash = decodeURIComponent((location.hash.match(/run=([^&]+)/) || [])[1] || '');
  const want = selectId || (cur && cur.id) || (runs.some((r) => r.id === hash) && hash) || (runs[0] && runs[0].id);
  if (want) select(want);
}

async function select(id) {
  if (STATIC) history.replaceState(null, '', '#run=' + encodeURIComponent(id));
  document.querySelectorAll('#runs li').forEach((li) => li.classList.toggle('on', li.dataset.id === id));
  cur = await api(`/api/runs/${encodeURIComponent(id)}`);
  $('#run').hidden = false;
  $('#empty').hidden = true;
  // Auto-pick a comparison: the newest run of the same task with the opposite mutex protocol.
  const sel = $('#compare');
  if (!sel.value || sel.value === id) {
    const peers = runs.filter((r) => r.id !== id && r.synthetic === cur.synthetic);
    const other = cur.stats.misses
      ? peers.find((r) => r.misses === 0) || peers.find((r) => r.piEnabled !== cur.piEnabled)
      : peers.find((r) => r.misses > 0 && /inversion|pi-off/.test(r.scenario || r.id)) || peers.find((r) => r.misses > 0);
    sel.value = other ? other.id : '';
  }
  cmp = sel.value ? await api(`/api/runs/${encodeURIComponent(sel.value)}`) : null;
  renderVerdict();
  renderFindings();
  drawStrip();
  drawHist();
  runBudget();
  const f = cur.diagnosis.findings[0];
  view = f ? padWin(f.missWindow || f.window) : cur.trace ? [0, cur.trace.durationNs] : null;
  if (cur.trace) fetchTimeline(); else { tl = null; drawTL(); }
}
$('#compare').onchange = () => cur && select(cur.id);

// ---------- verdict
function renderVerdict() {
  const s = cur.stats, d = cur.diagnosis, bad = s.misses > 0;
  $('#v-tag').className = 'tag' + (bad ? '' : ' clean');
  $('#v-tag').textContent = bad ? `${s.misses} deadline misses` : 'deadline met';
  $('#v-title').textContent = bad ? d.summary : `Every cycle met its ${s.deadlineUs} µs deadline.`;
  $('#v-sub').textContent = `${cur.command || cur.task || ''}  ·  ${cur.os ? cur.os.sysname + ' ' + cur.os.release + ' ' + (cur.os.machine || '') : ''}  ·  period ${cur.periodUs} µs  ·  ${cur.piEnabled ? 'PTHREAD_PRIO_INHERIT' : 'PTHREAD_PRIO_NONE'}${cur.synthetic ? '  ·  SYNTHETIC TEST DATA' : ''}`;
  const delta = (k, f) => (cmp ? `<div class="d">${esc(cmp.label)}: ${f(cmp)}</div>` : '');
  const k = [
    ['miss rate', `${(s.missRate * 100).toFixed(2)}<small>%</small>`, bad, delta('m', (c) => (c.stats.missRate * 100).toFixed(2) + '%')],
    ['p99 response', `${s.response.p99}<small>µs</small>`, s.response.p99 > s.deadlineUs, delta('p', (c) => c.stats.response.p99 + ' µs')],
    ['worst response', `${s.response.max}<small>µs</small>`, s.response.max > s.deadlineUs, delta('w', (c) => c.stats.response.max + ' µs')],
    ['p99 jitter', `${s.jitter.p99}<small>µs</small>`, false, delta('j', (c) => c.stats.jitter.p99 + ' µs')],
    ['cycles', `${s.cycles.toLocaleString()}`, false, `<div class="d">${cur.trace ? cur.trace.events.toLocaleString() + ' kernel events' : 'no trace'}</div>`],
  ];
  $('#kpis').innerHTML = k.map(([a, b, isBad, d2]) => `<div class="kpi${isBad ? ' bad' : ''}"><div class="k">${a}</div><div class="v">${b}</div>${d2}</div>`).join('');
}

// ---------- findings
function renderFindings() {
  const fs = cur.diagnosis.findings;
  $('#findings').innerHTML = fs.map((f, i) => `
  <article class="finding" style="animation-delay:${i * 80}ms">
    <div class="a">
      <div class="meta">CAUSE ${i + 1} · ${f.misses} of ${cur.diagnosis.missesInTrace} misses in trace · ${f.episodes} episodes · worst ${f.worstUs} µs</div>
      <h2>${esc(f.title)}</h2>
      <div class="share"><i data-w="${Math.round(f.share * 100)}"></i></div>
      <ul class="ev">${f.evidence.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>
    </div>
    <div class="b fix">
      <h4>Fix</h4><p>${esc(f.fix.summary)}</p>
      <pre class="code">${esc(f.fix.code)}</pre>
      ${f.fix.alternatives ? `<ul class="alts">${f.fix.alternatives.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` : ''}
      <div class="row">
        <button class="btn" data-explain="${f.id}"><svg><use href="#i-spark"/></svg>Explain</button>
        <button class="btn ghost" data-show="${i}"><svg><use href="#i-zoom"/></svg>Show in timeline</button>
      </div>
    </div>
  </article>`).join('');
  requestAnimationFrame(() => document.querySelectorAll('.share i').forEach((i) => (i.style.width = i.dataset.w + '%')));
  document.querySelectorAll('[data-show]').forEach((b) => b.onclick = () => {
    const f = fs[+b.dataset.show];
    view = padWin(f.missWindow || f.window);
    fetchTimeline();
    $('#tl').scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  document.querySelectorAll('[data-explain]').forEach((b) => b.onclick = () => explain(b.dataset.explain));
}

async function explain(fid) {
  $('#drawer').hidden = false;
  $('#d-src').textContent = 'reading the trace window…';
  $('#d-body').innerHTML = '<p class="typing"></p>';
  try {
    const r = await api(`/api/runs/${encodeURIComponent(cur.id)}/explain?finding=${fid}`);
    $('#d-src').textContent = r.source === 'offline' ? 'built-in explainer (no LLM key in .env)' + (r.note ? ' — ' + r.note : '') : `LLM: ${r.source}`;
    let html = esc(r.text).replace(/```[a-z]*\n?([\s\S]*?)```/g, '<pre>$1</pre>').replace(/\n\n/g, '</p><p>');
    html = `<p>${html}</p>`;
    if (r.code) html += `<h4 class="mono">Code change</h4><pre>${esc(r.code)}</pre>`;
    if (r.verify) html += `<h4 class="mono">Verify</h4><pre>${esc(r.verify)}</pre>`;
    typeIn($('#d-body'), html);
  } catch (e) { $('#d-body').textContent = e.message; }
}
function typeIn(el, html) {
  el.innerHTML = html;
  el.style.opacity = 0;
  el.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 400, fill: 'forwards' });
}
$('#drawer-x').onclick = () => ($('#drawer').hidden = true);

// ---------- canvas helpers
function sized(cv, h) {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth;
  const hh = h || cv.clientHeight || +cv.getAttribute('height');
  cv.width = w * dpr; cv.height = hh * dpr;
  cv.style.height = hh + 'px';
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { g, w, h: hh };
}

function drawStrip() {
  const { g, w, h } = sized($('#strip'), 120);
  const s = cur.stats, ser = s.series, dl = s.deadlineUs;
  const top = Math.max(dl * 1.6, Math.min(s.response.max, dl * 6));
  g.fillStyle = C.ink; g.fillRect(0, 0, w, h);
  const bw = w / ser.length;
  ser.forEach((v, i) => {
    const bh = Math.max(1, (Math.min(v, top) / top) * (h - 14));
    g.fillStyle = v > dl ? C.red : C.blue;
    g.fillRect(i * bw, h - bh, Math.max(1, bw - (bw > 3 ? 1 : 0)), bh);
  });
  const y = h - (dl / top) * (h - 14);
  g.strokeStyle = C.bone; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); g.setLineDash([]);
  g.fillStyle = C.bone; g.font = '11px \"IBM Plex Mono\", monospace'; g.fillText(`deadline ${dl} µs`, 6, y - 5);
  $('#strip-hint').textContent = `${s.cycles.toLocaleString()} cycles · worst per pixel shown`;
}

function drawHist() {
  const { g, w, h } = sized($('#hist'), 220);
  g.fillStyle = C.ink; g.fillRect(0, 0, w, h);
  const sets = [cur, cmp].filter(Boolean);
  const dl = cur.stats.deadlineUs;
  const max = Math.max(dl * 2, ...sets.map((r) => Math.min(r.stats.response.max * 1.05, dl * 6)));
  const N = 80, bw = max / N;
  const cols = sets.map((r) => {
    const c = new Array(N).fill(0);
    r.stats.histResponse.bins.forEach((n, i) => { c[Math.min(N - 1, Math.floor((i * r.stats.histResponse.binUs) / bw))] += n; });
    return c.map((n) => (n ? Math.log10(n + 1) : 0));
  });
  const top = Math.max(1, ...cols.flat());
  const colors = [cur.stats.misses ? C.red : C.blue, cmp && cmp.stats.misses ? C.red : C.blue];
  cols.forEach((c, k) => c.forEach((v, i) => {
    if (!v) return;
    const bh = (v / top) * (h - 30);
    const x = (i / N) * w;
    if (k === 0) { g.fillStyle = colors[0]; g.fillRect(x, h - 18 - bh, w / N - 1, bh); }
    else { g.strokeStyle = C.bone; g.lineWidth = 1.5; g.strokeRect(x + 0.75, h - 18 - bh, w / N - 2.5, bh); }
  }));
  const x = (dl / max) * w;
  g.strokeStyle = C.bone; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h - 18); g.stroke(); g.setLineDash([]);
  g.fillStyle = C.mute; g.font = '11px \"IBM Plex Mono\", monospace';
  for (let i = 0; i <= 4; i++) g.fillText(`${Math.round((i / 4) * max)} µs`, Math.min(w - 50, (i / 4) * w), h - 4);
  g.fillStyle = C.bone; g.fillText('deadline', x + 4, 12);
  $('#hist-hint').textContent = cmp ? `filled: ${cur.label}  ·  outline: ${cmp.label}  ·  log scale` : 'response time, log scale';
  $('#cmp').innerHTML = cmp ? [['misses', cur.stats.misses, cmp.stats.misses, ''], ['p99 response', cur.stats.response.p99, cmp.stats.response.p99, ' µs'], ['worst', cur.stats.response.max, cmp.stats.response.max, ' µs']]
    .map(([k, a, b, u]) => `<div>${k}<b>${a}${u} → ${b}${u}</b></div>`).join('') : '';
}

// ---------- timeline
function padWin([a, b]) { const p = Math.max((b - a) * 0.6, 2e6); return [Math.max(0, a - p), b + p]; }
async function fetchTimeline() {
  if (!view) return;
  const id = ++tlReq;
  const t = await api(`/api/runs/${encodeURIComponent(cur.id)}/timeline?from=${view[0]}&to=${view[1]}`);
  if (id !== tlReq) return;
  tl = t;
  drawTL();
}
let fetchT;
const refetch = () => { clearTimeout(fetchT); drawTL(); fetchT = setTimeout(fetchTimeline, 120); };
const LBL = 170, AX = 26, CPUH = 26, THH = 22;
let rows = [];

function drawTL() {
  const cv = $('#tl');
  const nLanes = tl ? Math.min(tl.lanes.length, 12) : 4;
  const { g, w, h } = sized(cv, tl ? AX + 12 + tl.cpus.length * (CPUH + 6) + nLanes * (THH + 2) + 10 : 200);
  g.fillStyle = C.ink; g.fillRect(0, 0, w, h);
  if (!tl || !view) { g.fillStyle = C.mute; g.font = '13px \"IBM Plex Mono\", monospace'; g.fillText(cur && !cur.trace ? 'This run has no kernel trace (timing only).' : 'loading…', 20, 40); return; }
  const [a, b] = view, W = w - LBL;
  const X = (t) => LBL + ((t - a) / (b - a)) * W;
  rows = [];
  let y = AX;
  const rel = new Set(cur.diagnosis.findings.flatMap((f) => f.threads.map((t) => t.key)));
  const nameOf = new Map(tl.lanes.map((l) => [l.key, l]));
  for (const c of tl.cpus) rows.push({ kind: 'cpu', y, h: CPUH, c, label: `CPU ${c.cpu}` }), (y += CPUH + 6);
  y += 6;
  for (const l of tl.lanes) { if (y + THH > h) break; rows.push({ kind: 'th', y, h: THH, l, label: l.name, sub: l.prio != null ? `prio ${l.prio}` : '' }); y += THH + 2; }

  // grid + axis
  g.font = '11px \"IBM Plex Mono\", monospace';
  const span = b - a, step = niceStep(span / 8);
  g.strokeStyle = C.ink3; g.fillStyle = C.mute;
  for (let t = Math.ceil(a / step) * step; t < b; t += step) {
    const x = X(t);
    g.beginPath(); g.moveTo(x, AX - 6); g.lineTo(x, h); g.stroke();
    g.fillText(`${(t / 1e6).toFixed(step < 1e6 ? 2 : step < 1e7 ? 1 : 0)}`, x + 3, 14);
  }
  g.fillText('ms', 6, 14);

  // misses (behind lanes)
  // merge overlapping miss windows so the overlay doesn't stack
  const merged = [];
  for (const [r0, r1] of [...tl.misses].sort((p, q) => p[0] - q[0])) {
    const last = merged[merged.length - 1];
    if (last && r0 <= last[1]) last[1] = Math.max(last[1], r1); else merged.push([r0, r1]);
  }
  for (const [r0, r1] of merged) {
    g.fillStyle = 'rgba(255,59,31,.09)';
    g.fillRect(X(r0), AX - 6, Math.max(2, X(r1) - X(r0)), h - AX + 6);
  }
  g.fillStyle = C.red;
  for (const [r0, r1] of tl.misses) g.fillRect(X(r0), AX - 6, Math.max(2, X(r1) - X(r0)), 3);
  g.fillStyle = C.ink;
  for (const [, r1] of tl.misses) g.fillRect(X(r1) - 0.5, AX - 6, 1, 3);

  for (const r of rows) {
    g.fillStyle = C.ink2; g.fillRect(LBL, r.y, W, r.h);
    if (r.kind === 'cpu') {
      for (const [t0, t1, key] of r.c.run) {
        const x0 = Math.max(LBL, X(t0)), x1 = Math.min(w, X(t1));
        if (x1 <= x0) continue;
        const ln = nameOf.get(key);
        const isT = key === cur.diagnosis.targetKey;
        const idle = ln && /idle|procnto/.test(ln.proc || '') && ln.prio === 0;
        g.fillStyle = isT ? C.blue : rel.has(key) ? C.bone : idle ? C.ink3 : C.grey;
        g.fillRect(x0, r.y + 4, Math.max(1, x1 - x0), r.h - 4);
        if (x1 - x0 > 44 && ln) { g.fillStyle = isT || !rel.has(key) ? C.bone : C.ink; g.fillText(ln.name.slice(0, Math.floor((x1 - x0 - 8) / 7)), x0 + 4, r.y + r.h - 7); }
      }
      g.fillStyle = C.yellow;
      for (const [t0] of r.c.irq) { const x = X(t0); if (x >= LBL) g.fillRect(x, r.y, 1.5, 3); }
    } else {
      for (const [t0, t1, st] of r.l.segs) {
        if (IDLE.has(st)) continue;
        const x0 = Math.max(LBL, X(t0)), x1 = Math.min(w, X(t1));
        if (x1 <= x0) continue;
        g.fillStyle = STATE[st] || C.grey;
        g.fillRect(x0, r.y + 3, Math.max(1, x1 - x0), r.h - 6);
        if (st === 'MUTEX' && x1 - x0 > 60) { g.fillStyle = C.ink; g.fillText('MUTEX', x0 + 4, r.y + r.h - 7); }
      }
    }
    // labels
    g.fillStyle = C.ink; g.fillRect(0, r.y, LBL - 1, r.h);
    const isT = r.l && r.l.target;
    g.fillStyle = isT ? C.blue : r.kind === 'cpu' ? C.mute : r.l.relevant ? C.bone : C.mute;
    g.font = `${isT || (r.l && r.l.relevant) ? 600 : 400} 12px "IBM Plex Mono", monospace`;
    g.fillText(r.label.slice(0, 15), 10, r.y + r.h - 7);
    if (r.sub) { g.fillStyle = C.mute; g.font = '10px \"IBM Plex Mono\", monospace'; g.fillText(r.sub, LBL - 50, r.y + r.h - 7); }
    g.font = '11px \"IBM Plex Mono\", monospace';
  }
  g.fillStyle = C.line; g.fillRect(LBL - 1, AX - 6, 1, h);
}
function niceStep(x) { const p = Math.pow(10, Math.floor(Math.log10(x))); const n = x / p; return (n < 2 ? 1 : n < 5 ? 2 : 5) * p; }

(function wireTL() {
  const cv = $('#tl'), tip = $('#tip');
  let drag = null;
  cv.addEventListener('wheel', (e) => {
    if (!view) return;
    e.preventDefault();
    const r = cv.getBoundingClientRect(), W = r.width - LBL;
    const f = Math.max(0, (e.clientX - r.left - LBL) / W);
    const t = view[0] + f * (view[1] - view[0]);
    const k = Math.exp(e.deltaY * 0.0015);
    const span = Math.max(2e4, Math.min(cur.trace.durationNs * 1.05, (view[1] - view[0]) * k));
    view = [t - f * span, t + (1 - f) * span];
    refetch();
  }, { passive: false });
  cv.addEventListener('mousedown', (e) => { drag = { x: e.clientX, v: [...view] }; cv.classList.add('drag'); });
  window.addEventListener('mouseup', () => { drag = null; cv.classList.remove('drag'); });
  cv.addEventListener('mousemove', (e) => {
    if (!view || !tl) return;
    const r = cv.getBoundingClientRect(), W = r.width - LBL;
    if (drag) {
      const dt = ((e.clientX - drag.x) / W) * (drag.v[1] - drag.v[0]);
      view = [drag.v[0] - dt, drag.v[1] - dt];
      tip.hidden = true;
      return refetch();
    }
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const t = view[0] + ((px - LBL) / W) * (view[1] - view[0]);
    const row = rows.find((x) => py >= x.y && py <= x.y + x.h);
    let html = '';
    if (row && px > LBL) {
      if (row.kind === 'th') {
        const s = row.l.segs.find(([a, b]) => t >= a && t <= b);
        if (s) html = `<b>${esc(row.l.name)}</b>${row.l.prio != null ? ' · prio ' + row.l.prio : ''}<br>${s[2]} for ${fmtMs(s[1] - s[0])}<br>from +${fmtMs(s[0])}`;
      } else {
        const s = row.c.run.find(([a, b]) => t >= a && t <= b);
        const l = s && tl.lanes.find((x) => x.key === s[2]);
        if (s) html = `<b>CPU ${row.c.cpu}</b> running ${esc(l ? l.name : s[2])}<br>for ${fmtMs(s[1] - s[0])}`;
      }
      const m = tl.misses.find(([a, b]) => t >= a && t <= b);
      if (m) html += `<br><span style="color:#c4210a">cycle ${m[2]} missed: ${((m[1] - m[0]) / 1000).toFixed(0)} µs (${m[3].replace('_', ' ')})</span>`;
    }
    tip.hidden = !html;
    if (html) { tip.innerHTML = html; tip.style.left = Math.min(px + 14, r.width - 330) + 'px'; tip.style.top = py + 14 + 'px'; }
  });
  cv.addEventListener('mouseleave', () => (tip.hidden = true));
})();
$('#btn-worst').onclick = () => { const f = cur.diagnosis.findings[0]; if (f) { view = padWin(f.missWindow || f.window); fetchTimeline(); } };
$('#btn-fit').onclick = () => { view = [0, cur.trace.durationNs]; fetchTimeline(); };

// ---------- budget
$('#budget').onsubmit = (e) => { e.preventDefault(); runBudget(); };
async function runBudget() {
  const fd = new FormData($('#budget'));
  const q = new URLSearchParams();
  const mm = fd.get('maxMissRate'); if (mm !== '') q.set('maxMissRate', +mm / 100);
  for (const k of ['p99Us', 'jitterP99Us']) if (fd.get(k)) q.set(k, fd.get(k));
  const r = await api(`/api/runs/${encodeURIComponent(cur.id)}/check?${q}`);
  $('#budget-out').innerHTML = `<div class="big-verdict ${r.pass ? 'pass' : 'fail'}"><svg><use href="#i-${r.pass ? 'check' : 'x'}"/></svg>${r.pass ? 'PASS' : 'FAIL'}</div>` +
    r.results.map((x) => `<div class="verdict-row"><span>${x.name}</span><span class="${x.pass ? 'pass' : 'fail'}">${x.actual} ${x.unit} / ${x.limit} ${x.unit}</span></div>`).join('');
  const flags = [mm !== '' ? `--max-miss-rate ${+mm / 100}` : '', fd.get('p99Us') ? `--p99-us ${fd.get('p99Us')}` : '', fd.get('jitterP99Us') ? `--jitter-p99-us ${fd.get('jitterP99Us')}` : ''].filter(Boolean).join(' ');
  $('#budget-cli').textContent = `$ deadline check --target $QNX_IP ${flags} -- ${cur.command || 'armctl -i'}`;
}

// ---------- report, upload, live
$('#btn-report').onclick = async () => {
  if (!cur) return;
  if (STATIC) { const r = await api(`/api/runs/${encodeURIComponent(cur.id)}/report${cmp ? '?compare=' + encodeURIComponent(cmp.id) : ''}`); window.open(URL.createObjectURL(new Blob([r.html], { type: 'text/html' })), '_blank'); return; }
  window.open(`/api/runs/${encodeURIComponent(cur.id)}/report${cmp ? '?compare=' + encodeURIComponent(cmp.id) : ''}`, '_blank');
};
const drop = $('#drop');
['dragover', 'dragenter'].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('hover'); }));
['dragleave', 'drop'].forEach((ev) => document.addEventListener(ev, () => drop.classList.remove('hover')));
document.addEventListener('drop', (e) => { e.preventDefault(); upload(e.dataTransfer.files); });
$('#files').onchange = (e) => upload(e.target.files);
async function upload(list) {
  const files = {};
  for (const f of list) {
    const t = await f.text();
    if (/meta.*\.json$/.test(f.name)) files.meta = t; else if (/\.csv$/.test(f.name)) files.cycles = t; else files.trace = t;
  }
  if (!files.meta) files.meta = JSON.stringify({ label: 'upload' });
  const r = await api('/api/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(files) });
  loadRuns(r.id);
}
if (STATIC) {
  $('#live').classList.add('on');
  $('#live span').textContent = window.DeadlineStatic.banner;
} else {
  const es = new EventSource('/api/events');
  es.onopen = () => $('#live').classList.add('on');
  es.onerror = () => $('#live').classList.remove('on');
  es.addEventListener('run', (e) => loadRuns(JSON.parse(e.data).id));
}
window.addEventListener('resize', () => { if (!cur) return; drawStrip(); drawHist(); drawTL(); });
loadRuns();
