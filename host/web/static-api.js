'use strict';
// In-browser Deadline: the same analyzer as the host server, running on captures
// fetched from ./data/ (and on files the visitor drops in). Used by the site demo.
(function () {
  const E = window.DeadlineEngine;
  const runs = new Map(); // id -> { entry, files?, run? }
  let listed = null;
  const json = (x) => Promise.resolve(JSON.parse(JSON.stringify(x)));

  async function list() {
    if (!listed) {
      const idx = await fetch('data/index.json').then((r) => r.json());
      for (const e of idx) runs.set(e.id, { entry: e });
      listed = true;
    }
    return [...runs.values()].map((r) => r.entry);
  }
  async function get(id) {
    await list();
    const r = runs.get(id);
    if (!r) throw new Error('no such run');
    if (!r.run) {
      const files = r.files || {};
      if (!r.files) {
        for (const [k, f] of [['meta', 'meta.json'], ['cycles', 'cycles.csv'], ['trace', 'trace.txt']]) {
          const res = await fetch(`data/${encodeURIComponent(id)}/${f}`);
          if (res.ok) files[k] = await res.text();
        }
      }
      r.run = E.analyzeFiles(files, id);
      r.summary = E.summarize(r.run);
    }
    return r;
  }

  async function api(p, o = {}) {
    const u = new URL(p, location.href);
    const seg = u.pathname.replace(/^.*\/api\//, '').split('/').filter(Boolean);
    if (seg[0] !== 'runs') throw new Error('not found');
    if (!seg[1] && (o.method || 'GET') === 'POST') {
      const files = JSON.parse(o.body);
      const id = `upload-${Date.now().toString(36)}`;
      const run = E.analyzeFiles(files, id);
      const s = E.summarize(run);
      const entry = { id, label: s.label === id ? 'your upload' : s.label, synthetic: s.synthetic, piEnabled: s.piEnabled, cycles: s.stats.cycles, misses: s.stats.misses, p99: s.stats.response.p99, summary: s.diagnosis.summary, mtime: Date.now() };
      runs.set(id, { entry, run, summary: s });
      return { id };
    }
    if (!seg[1]) return json((await list()).sort((a, b) => (b.mtime || 0) - (a.mtime || 0)));
    const r = await get(decodeURIComponent(seg[1]));
    const q = u.searchParams;
    if (!seg[2]) return json(r.summary);
    if (seg[2] === 'timeline') return json(E.timeline(r.run, parseFloat(q.get('from')), parseFloat(q.get('to'))));
    if (seg[2] === 'excerpt') return json({ text: E.excerpt(r.run, +q.get('from'), +q.get('to'), 400) });
    if (seg[2] === 'explain') {
      const f = r.summary.diagnosis.findings.find((x) => x.id === q.get('finding')) || r.summary.diagnosis.findings[0];
      const out = await E.explain(r.summary, f, '');
      out.note = 'Live demo: built-in explainer. Self-host with an API key in .env for LLM answers.';
      return out;
    }
    if (seg[2] === 'check') {
      const n = (k) => (q.has(k) ? parseFloat(q.get(k)) : null);
      return json(E.check(r.summary, { maxMissRate: n('maxMissRate'), p99Us: n('p99Us'), jitterP99Us: n('jitterP99Us'), maxUs: n('maxUs') }));
    }
    if (seg[2] === 'report') {
      const all = [r.summary];
      if (q.get('compare')) all.push((await get(q.get('compare'))).summary);
      return { html: E.report(all) };
    }
    throw new Error('not found');
  }

  window.DeadlineStatic = { api, banner: 'live demo · analysis runs in your browser' };
})();
