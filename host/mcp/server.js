#!/usr/bin/env node
'use strict';
// deadline-mcp: Model Context Protocol server (stdio, JSON-RPC 2.0) so AI coding
// assistants can ask "why did armctl miss its deadline?" and get structured findings.
//   claude mcp add deadline -- node /path/to/deadline/host/mcp/server.js
const path = require('path');
const { loadRun, summarize, excerpt } = require('../src/run');
const { runDirs } = require('../src/server');
const { check } = require('../src/check');

const ROOT = path.join(__dirname, '..');
const roots = () => [path.join(process.env.DEADLINE_DATA || path.join(ROOT, 'data'), 'runs'), path.join(ROOT, '..', 'samples'),
  ...(process.env.DEADLINE_SYNTHETIC ? [path.join(ROOT, 'fixtures')] : [])];

function runs() {
  return runDirs(roots()).map((d) => ({ d, s: summarize(loadRun(d)) }))
    .sort((a, b) => require('fs').statSync(b.d).mtimeMs - require('fs').statSync(a.d).mtimeMs);
}
function pick(id, task) {
  const all = runs();
  if (id) return all.find((r) => r.s.id === id || r.s.label === id);
  const withMiss = all.filter((r) => (!task || r.s.task === task) && r.s.stats.misses > 0);
  return withMiss[0] || all.find((r) => !task || r.s.task === task);
}
const brief = (s) => ({ id: s.id, label: s.label, task: s.task, command: s.command, synthetic: s.synthetic, cycles: s.stats.cycles, misses: s.stats.misses, missRate: s.stats.missRate, deadlineUs: s.deadlineUs, response: s.stats.response, jitter: s.stats.jitter });

const TOOLS = [
  { name: 'list_runs', description: 'List captured QNX timing runs (newest first) with miss counts and p99 response time.', inputSchema: { type: 'object', properties: {} },
    run: () => runs().map((r) => brief(r.s)) },
  { name: 'why_missed_deadline', description: 'Explain why a real-time task missed its deadline on QNX: root cause, threads, priorities, timestamps, evidence and the fix. Defaults to the newest run with misses.',
    inputSchema: { type: 'object', properties: { run: { type: 'string', description: 'run id or label' }, task: { type: 'string', description: 'task name, e.g. armctl' } } },
    run: (a) => { const r = pick(a.run, a.task); if (!r) throw new Error('no runs captured yet'); return { run: brief(r.s), summary: r.s.diagnosis.summary, findings: r.s.diagnosis.findings.map((f) => ({ cause: f.title, kind: f.kind, misses: f.misses, episodes: f.episodes, worstUs: f.worstUs, share: f.share, threads: f.threads, evidence: f.evidence, fix: f.fix })) }; } },
  { name: 'compare_runs', description: 'Compare two runs (e.g. before and after a fix): miss rate, p99 and worst response, jitter.',
    inputSchema: { type: 'object', properties: { before: { type: 'string' }, after: { type: 'string' } }, required: ['before', 'after'] },
    run: (a) => { const x = pick(a.before), y = pick(a.after); if (!x || !y) throw new Error('run not found'); return { before: brief(x.s), after: brief(y.s), p99ImprovementUs: +(x.s.stats.response.p99 - y.s.stats.response.p99).toFixed(1), missesRemoved: x.s.stats.misses - y.s.stats.misses }; } },
  { name: 'check_timing_budget', description: 'Evaluate timing budgets (unit tests for timing) against a run. Returns pass/fail per budget.',
    inputSchema: { type: 'object', properties: { run: { type: 'string' }, maxMissRate: { type: 'number' }, p99Us: { type: 'number' }, jitterP99Us: { type: 'number' }, maxUs: { type: 'number' } } },
    run: (a) => { const r = pick(a.run); if (!r) throw new Error('run not found'); return check(r.s, { maxMissRate: a.maxMissRate ?? 0, p99Us: a.p99Us ?? null, jitterP99Us: a.jitterP99Us ?? null, maxUs: a.maxUs ?? null }); } },
  { name: 'get_trace_window', description: 'Return the QNX kernel events (thread states, interrupts, user events) in a time window of a run, in ms from trace start. Omit times to get the worst episode.',
    inputSchema: { type: 'object', properties: { run: { type: 'string' }, fromMs: { type: 'number' }, toMs: { type: 'number' } } },
    run: (a) => { const r = pick(a.run); if (!r) throw new Error('run not found'); const f = r.s.diagnosis.findings[0]; const from = a.fromMs != null ? a.fromMs * 1e6 : f ? f.window[0] - 2e5 : 0; const to = a.toMs != null ? a.toMs * 1e6 : f ? f.window[1] + 2e5 : 5e6; return { run: r.s.id, fromMs: from / 1e6, toMs: to / 1e6, events: excerpt(loadRun(r.d), from, to, 300) }; } },
];

function main() {
  let buf = '';
  const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); continue; }
      handle(msg, send);
    }
  });
}

function handle(msg, send) {
  const { id, method, params = {} } = msg;
  if (id === undefined) return; // notification
  const ok = (result) => send({ jsonrpc: '2.0', id, result });
  try {
    if (method === 'initialize') return ok({ protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'deadline-mcp', version: '1.0.0' } });
    if (method === 'ping') return ok({});
    if (method === 'tools/list') return ok({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    if (method === 'tools/call') {
      const t = TOOLS.find((x) => x.name === params.name);
      if (!t) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${params.name}` } });
      try {
        const out = t.run(params.arguments || {});
        return ok({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: Array.isArray(out) ? { runs: out } : out });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: e.message }], isError: true });
      }
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
  }
}

if (require.main === module) main();
module.exports = { main, TOOLS };
