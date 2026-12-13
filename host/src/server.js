'use strict';
// Deadline host server: TCP ingest for deadline-agent + HTTP API + web UI.
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { loadRun, summarize, timeline, excerpt } = require('./run');
const { explain } = require('./explain');
const { report } = require('./report');
const { check } = require('./check');

const WEB = path.join(__dirname, '..', 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' };

function loadEnv(file) {
  try {
    for (const l of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env: Explain uses the built-in engine */ }
}

function runDirs(roots) {
  const out = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const d of fs.readdirSync(root)) {
      const p = path.join(root, d);
      if (fs.existsSync(path.join(p, 'meta.json'))) out.push(p);
    }
  }
  return out;
}

function start({ port = 8080, ingestPort = 7878, dataDir, extraRoots = [], quiet = false }) {
  const runsDir = path.join(dataDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const roots = [runsDir, ...extraRoots];
  const clients = new Set();
  const log = (...a) => { if (!quiet) console.log(...a); };
  const findRun = (id) => runDirs(roots).find((d) => path.basename(d) === id);
  const notify = (id) => { for (const c of clients) c.write(`event: run\ndata: ${JSON.stringify({ id })}\n\n`); };

  function saveRun(files, labelHint) {
    const meta = files.meta ? JSON.parse(files.meta) : {};
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    const id = `${stamp}-${(meta.label || labelHint || meta.scenario || 'run').replace(/[^\w.-]+/g, '_')}`;
    const dir = path.join(runsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), files.meta || '{}');
    if (files.cycles) fs.writeFileSync(path.join(dir, 'cycles.csv'), files.cycles);
    if (files.trace) fs.writeFileSync(path.join(dir, 'trace.txt'), files.trace);
    if (files.kev) fs.writeFileSync(path.join(dir, 'trace.kev'), files.kev);
    return id;
  }

  // --- TCP ingest: "DLv1 <type> <name> <bytes>\n<bytes>" frames, ended by "DLv1 end - 0\n"
  const ingest = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    const files = {};
    let want = null;
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (!want) {
          const nl = buf.indexOf(10);
          if (nl < 0) return;
          const hdr = buf.slice(0, nl).toString().trim().split(' ');
          buf = buf.slice(nl + 1);
          if (hdr[0] !== 'DLv1') { sock.end('ERR bad frame\n'); return; }
          if (hdr[1] === 'end') {
            try {
              const id = saveRun({ meta: files.meta, cycles: files.cycles, trace: files.trace, kev: files.kev });
              const s = summarize(loadRun(path.join(runsDir, id)));
              sock.end(`OK ${id}: ${s.diagnosis.summary}\n`);
              log(`ingest: ${id} from ${sock.remoteAddress} - ${s.stats.misses} misses / ${s.stats.cycles} cycles`);
              notify(id);
            } catch (e) { sock.end(`ERR ${e.message}\n`); }
            return;
          }
          want = { type: hdr[1], n: parseInt(hdr[3], 10) };
        }
        if (buf.length < want.n) return;
        const body = buf.slice(0, want.n);
        buf = buf.slice(want.n);
        files[want.type] = want.type === 'kev' ? body : body.toString('utf8');
        want = null;
      }
    });
    sock.on('error', () => {});
  });
  ingest.listen(ingestPort, '0.0.0.0', () => log(`deadline: agent ingest on tcp/${ingestPort}`));

  // --- HTTP
  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const body = (req) => new Promise((ok, bad) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 200e6) req.destroy(); }); req.on('end', () => ok(b)); req.on('error', bad); });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname.split('/').filter(Boolean);
    try {
      if (p[0] === 'api') {
        if (p[1] === 'events') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
          res.write(': hi\n\n');
          clients.add(res);
          req.on('close', () => clients.delete(res));
          return;
        }
        if (p[1] === 'runs' && !p[2] && req.method === 'GET') {
          const list = runDirs(roots).map((d) => {
            try { const s = summarize(loadRun(d)); return { id: s.id, label: s.label, synthetic: s.synthetic, scenario: s.scenario, piEnabled: s.piEnabled, cycles: s.stats.cycles, misses: s.stats.misses, p99: s.stats.response.p99, summary: s.diagnosis.summary, mtime: fs.statSync(d).mtimeMs }; } catch (e) { return { id: path.basename(d), error: e.message }; }
          }).sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
          return json(res, 200, list);
        }
        if (p[1] === 'runs' && !p[2] && req.method === 'POST') {
          const files = JSON.parse(await body(req)); // {meta, cycles, trace} as text, from drag & drop
          const id = saveRun(files, 'upload');
          notify(id);
          return json(res, 200, { id });
        }
        if (p[1] === 'runs' && p[2]) {
          const dir = findRun(p[2]);
          if (!dir) return json(res, 404, { error: 'no such run' });
          const run = loadRun(dir);
          const s = summarize(run);
          if (!p[3]) return json(res, 200, s);
          if (p[3] === 'timeline') return json(res, 200, timeline(run, parseFloat(u.searchParams.get('from')), parseFloat(u.searchParams.get('to'))));
          if (p[3] === 'excerpt') return json(res, 200, { text: excerpt(run, +u.searchParams.get('from'), +u.searchParams.get('to'), 400) });
          if (p[3] === 'explain') {
            const f = s.diagnosis.findings.find((x) => x.id === u.searchParams.get('finding')) || s.diagnosis.findings[0];
            const win = f ? excerpt(run, f.window[0] - 200000, f.window[1] + 200000, 120) : '';
            return json(res, 200, await explain(s, f, win));
          }
          if (p[3] === 'check') {
            const num = (k) => (u.searchParams.has(k) ? parseFloat(u.searchParams.get(k)) : null);
            return json(res, 200, check(s, { maxMissRate: num('maxMissRate'), p99Us: num('p99Us'), jitterP99Us: num('jitterP99Us'), maxUs: num('maxUs') }));
          }
          if (p[3] === 'report') {
            const runs = [s];
            const other = u.searchParams.get('compare');
            if (other && findRun(other)) runs.push(summarize(loadRun(findRun(other))));
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            return res.end(report(runs));
          }
        }
        return json(res, 404, { error: 'not found' });
      }
      let f = path.normalize(path.join(WEB, u.pathname === '/' ? 'index.html' : u.pathname));
      if (!f.startsWith(WEB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(WEB, 'index.html');
      res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
      fs.createReadStream(f).pipe(res);
    } catch (e) {
      json(res, 500, { error: e.message });
    }
  });
  server.listen(port, () => log(`deadline: web UI on http://localhost:${port}`));
  return { server, ingest };
}

module.exports = { start, loadEnv, runDirs };
