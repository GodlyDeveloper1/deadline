#!/usr/bin/env node
// Static site build: wraps pages/*.html in the shared layout (header + footer) and renders
// Docs and Codelab straight from the repo's README.md and CODELAB.md. Output: dist/
'use strict';
const fs = require('fs');
const path = require('path');

const SITE = __dirname;
const REPO = path.join(SITE, '..');
const OUT = path.join(SITE, 'dist');
const NAV = [['/app/', 'Live demo'], ['/developers', 'For developers'], ['/teams', 'For teams & CI'], ['/safety', 'For safety engineers'], ['/docs', 'Docs'], ['/codelab', 'Codelab']];
const GH = 'https://github.com/GodlyDeveloper1/deadline';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Small Markdown renderer: headings, fenced code, tables, lists, blockquotes, paragraphs, inline.
function md(src) {
  const inline = (s) => esc(s)
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, u) => `<img class="shot-img" alt="${alt}" src="${u === 'docs/screenshot.png' ? '/assets/app.png' : u}">`)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, t, u) => `<a href="${u.replace(/^CODELAB\.md$/, '/codelab')}">${t}</a>`);
  const lines = src.split('\n');
  const out = [];
  const toc = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^```/.test(l)) {
      const lang = l.slice(3).trim();
      const buf = [];
      while (++i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i]);
      out.push(lang === 'mermaid' ? `<pre class="mermaid">${esc(buf.join('\n'))}</pre>` : `<pre class="code"><code>${esc(buf.join('\n'))}</code></pre>`);
    } else if (/^#{1,4} /.test(l)) {
      const n = l.match(/^#+/)[0].length;
      const t = l.slice(n + 1);
      const id = t.toLowerCase().replace(/[^\w]+/g, '-').replace(/^-|-$/g, '');
      if (n === 2) toc.push([id, t.replace(/\(.*\)$/, '').trim()]);
      out.push(`<h${n} id="${id}">${inline(t)}</h${n}>`);
    } else if (/^\|/.test(l)) {
      const rows = [];
      while (i < lines.length && /^\|/.test(lines[i])) rows.push(lines[i++]);
      i--;
      const cells = (r) => r.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = cells(rows[0]);
      const body = rows.slice(2).map(cells);
      out.push(`<div class="tbl"><table>${head.some(Boolean) ? `<thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>` : ''}<tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
    } else if (/^\s*([-*]|\d+\.) /.test(l)) {
      const ordered = /^\s*\d+\./.test(l);
      const items = [];
      while (i < lines.length && (/^\s*([-*]|\d+\.) /.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        if (/^\s*([-*]|\d+\.) /.test(lines[i]) && !/^\s{3,}/.test(lines[i])) items.push(lines[i].replace(/^\s*([-*]|\d+\.) /, ''));
        else items[items.length - 1] += '\n' + lines[i].trim();
        i++;
      }
      i--;
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((it) => `<li>${it.split('\n').map((x) => (/^([-*]|\|)/.test(x) ? inline(x.replace(/^[-*] /, '• ')) : inline(x))).join('<br>')}</li>`).join('')}</${tag}>`);
    } else if (/^> /.test(l)) {
      const buf = [];
      while (i < lines.length && /^> ?/.test(lines[i])) buf.push(lines[i++].replace(/^> ?/, ''));
      i--;
      out.push(`<blockquote>${inline(buf.join(' '))}</blockquote>`);
    } else if (/^---\s*$/.test(l)) out.push('<hr>');
    else if (l.trim()) {
      const buf = [l];
      while (i + 1 < lines.length && lines[i + 1].trim() && !/^(#|```|\||>|\s*[-*] |\s*\d+\. |---)/.test(lines[i + 1])) buf.push(lines[++i]);
      out.push(`<p>${inline(buf.join(' '))}</p>`);
    }
  }
  return { html: out.join('\n'), toc };
}

const icon = (id) => `<svg class="ic" aria-hidden="true"><use href="/assets/icons.svg#${id}"/></svg>`;

function layout({ title, desc, body, active, cls = '' }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${desc}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:image" content="/assets/og.png">
<link rel="icon" href="/assets/favicon.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600;700&family=IBM+Plex+Sans+Condensed:wght@400;500;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/assets/site.css">
</head>
<body class="${cls}">
<header class="nav" id="nav">
  <a class="logo" href="/">${icon('wave')}<span>Deadline</span></a>
  <nav class="links">${NAV.map(([h, t]) => `<a href="${h}"${active === h ? ' class="on"' : ''}>${t}</a>`).join('')}</nav>
  <a class="btn" href="${GH}">${icon('github')}GitHub</a>
  <button class="menu" id="menu" aria-label="Menu">${icon('menu')}</button>
</header>
${body}
<footer class="foot">
  <div class="foot-top">
    <div class="foot-brand">
      <a class="logo" href="/">${icon('wave')}<span>Deadline</span></a>
      <p>Find out why your real-time system missed its deadline. Built for QNX 8.0.</p>
    </div>
    <div><h5>Product</h5><a href="/developers">For developers</a><a href="/teams">For teams &amp; CI</a><a href="/safety">For safety engineers</a></div>
    <div><h5>Learn</h5><a href="/docs">Docs</a><a href="/codelab">Codelab</a><a href="${GH}">Source</a></div>
    <div><h5>Company</h5><a href="/about">About</a><a href="/contact">Contact</a><a href="mailto:godlydeveloper1@gmail.com">godlydeveloper1@gmail.com</a></div>
  </div>
  <div class="foot-bot">
    <span>© 2026 Diaguren Labs · Lagos, Nigeria</span>
    <span class="soc"><a href="https://x.com/DiagurenDev" aria-label="X">${icon('x')}</a><a href="${GH}" aria-label="GitHub">${icon('github')}</a><a href="mailto:godlydeveloper1@gmail.com" aria-label="Email">${icon('mail')}</a></span>
    <span>Apache-2.0 · QNX is a trademark of BlackBerry Limited</span>
  </div>
</footer>
<script src="/assets/site.js"></script>
${body.includes('class="mermaid"') ? '<script type="module">import m from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";m.initialize({startOnLoad:true,theme:"base",themeVariables:{primaryColor:"#EFEBE0",primaryBorderColor:"#0C0C0B",lineColor:"#0C0C0B",fontFamily:"IBM Plex Mono"}});</script>' : ''}
</body>
</html>`;
}

function docPage(file, route, title, desc, kicker) {
  const { html, toc } = md(fs.readFileSync(path.join(REPO, file), 'utf8').replace(/^# .*\n/, '').replace(/^\[!\[.*\n/m, ''));
  const h1 = fs.readFileSync(path.join(REPO, file), 'utf8').match(/^# (.*)/)[1];
  return layout({
    title, desc, active: route, cls: 'paper',
    body: `<main class="doc">
  <aside class="toc"><div class="kicker">${kicker}</div><nav>${toc.map(([id, t]) => `<a href="#${id}">${esc(t)}</a>`).join('')}</nav><a class="btn small" href="${GH}/blob/main/${file}">${icon('github')}View on GitHub</a></aside>
  <article class="prose"><div class="kicker">${kicker}</div><h1>${esc(h1)}</h1>${html}</article>
</main>`,
  });
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
fs.cpSync(path.join(SITE, 'assets'), path.join(OUT, 'assets'), { recursive: true });
for (const f of fs.readdirSync(path.join(SITE, 'pages'))) {
  const raw = fs.readFileSync(path.join(SITE, 'pages', f), 'utf8');
  const meta = Object.fromEntries([...raw.matchAll(/<!--\s*(\w+):\s*(.*?)\s*-->/g)].map((m) => [m[1], m[2]]));
  const name = f.replace('.html', '');
  const route = name === 'index' ? '/' : '/' + name;
  const body = raw.replace(/<!--\s*\w+:.*?-->\n?/g, '').replace(/\{\{icon:([\w-]+)\}\}/g, (_, i) => icon(i)).replace(/\{\{GH\}\}/g, GH);
  fs.writeFileSync(path.join(OUT, name + '.html'), layout({ title: meta.title, desc: meta.desc, body, active: route, cls: meta.cls || '' }));
}
fs.writeFileSync(path.join(OUT, 'docs.html'), docPage('README.md', '/docs', 'Docs — Deadline', 'Build, run and integrate Deadline on QNX 8.0.', 'Documentation'));
fs.writeFileSync(path.join(OUT, 'codelab.html'), docPage('CODELAB.md', '/codelab', 'Codelab: find a priority inversion on QNX in 15 minutes — Deadline', 'A hands-on QNX 8.0 codelab.', 'Codelab · 15 min'));

// ---------- live demo: the real web app + analyzer running in the browser (dist/app)
const HOST = path.join(REPO, 'host');
function bundle(mods) {
  let out = '(function(){var defs={},cache={};function req(n){n=n.split("/").pop().replace(/\\.js$/,"");if(cache[n])return cache[n].exports;var m=cache[n]={exports:{}};defs[n](m,m.exports,req);return m.exports;}\n';
  for (const m of mods) out += `defs[${JSON.stringify(m)}]=function(module,exports,require){\n${fs.readFileSync(path.join(HOST, 'src', m + '.js'), 'utf8')}\n};\n`;
  out += 'var run=req("run"),E={analyzeFiles:run.analyzeFiles,summarize:run.summarize,timeline:run.timeline,excerpt:run.excerpt,check:req("check").check,explain:req("explain").explain,report:req("report").report};window.DeadlineEngine=E;})();\n';
  return out;
}
const APP = path.join(OUT, 'app');
fs.mkdirSync(path.join(APP, 'data'), { recursive: true });
fs.writeFileSync(path.join(APP, 'engine.js'), bundle(['traceparse', 'stats', 'model', 'diagnose', 'run', 'check', 'explain', 'report']));
for (const f of ['app.js', 'app.css', 'icon.svg', 'static-api.js']) fs.copyFileSync(path.join(HOST, 'web', f), path.join(APP, f));
let html = fs.readFileSync(path.join(HOST, 'web', 'index.html'), 'utf8')
  .replace('href="/icon.svg"', 'href="icon.svg"').replace('href="/app.css"', 'href="app.css"')
  .replace('<script src="/app.js"></script>', '<script src="engine.js"></script>\n<script src="static-api.js"></script>\n<script src="app.js"></script>')
  .replace('<title>Deadline — why did it miss?</title>', '<title>Live demo — Deadline</title>');
fs.writeFileSync(path.join(APP, 'index.html'), html);

// Runs: every real capture in samples/; if there are none yet, the synthetic bug zoo (clearly labelled).
const { analyzeFiles, summarize } = require(path.join(HOST, 'src', 'run.js'));
const sources = [];
const SAMPLES = path.join(REPO, 'samples');
if (fs.existsSync(SAMPLES)) for (const d of fs.readdirSync(SAMPLES)) {
  const dir = path.join(SAMPLES, d);
  if (!fs.existsSync(path.join(dir, 'meta.json'))) continue;
  const rd = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null);
  sources.push({ id: d, files: { meta: rd('meta.json'), cycles: rd('cycles.csv'), trace: rd('trace.txt') } });
}
if (!sources.length) {
  const { simulate } = require(path.join(HOST, 'tools', 'synth.js'));
  for (const sc of ['inversion', 'longcs', 'starve', 'overrun', 'healthy']) {
    const r = simulate({ scenario: sc, seconds: 3 });
    sources.push({ id: `synthetic-${sc}`, files: { meta: JSON.stringify(r.meta), cycles: r.csv, trace: r.trace } });
  }
}
const index = [];
sources.forEach((src, i) => {
  const s = summarize(analyzeFiles(src.files, src.id));
  const dir = path.join(APP, 'data', src.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), src.files.meta);
  if (src.files.cycles) fs.writeFileSync(path.join(dir, 'cycles.csv'), src.files.cycles);
  if (src.files.trace) fs.writeFileSync(path.join(dir, 'trace.txt'), src.files.trace);
  const ORDER = ['pi-off', 'pi-on', 'inversion', 'longcs', 'starve', 'overrun', 'healthy'];
  const rank = ORDER.indexOf(src.id) >= 0 ? ORDER.indexOf(src.id) : ORDER.length + i;
  index.push({ id: src.id, label: s.label, synthetic: s.synthetic, scenario: s.scenario, piEnabled: s.piEnabled, cycles: s.stats.cycles, misses: s.stats.misses, p99: s.stats.response.p99, summary: s.diagnosis.summary, top: s.diagnosis.findings[0] ? s.diagnosis.findings[0].kind : null, mtime: 1000 - rank });
});
fs.writeFileSync(path.join(APP, 'data', 'index.json'), JSON.stringify(index));
fs.writeFileSync(path.join(OUT, 'zoo.json'), JSON.stringify(index.map(({ id, label, synthetic, scenario, misses, cycles, p99, top, summary }) => ({ id, label, synthetic, scenario, misses, cycles, p99, top, summary }))));
console.log('built', fs.readdirSync(OUT).join(' '), '| demo runs:', index.map((r) => r.id).join(', '));
