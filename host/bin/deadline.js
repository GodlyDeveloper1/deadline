#!/usr/bin/env node
'use strict';
// deadline - find out why your real-time system missed its deadline.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { loadRun, summarize } = require('../src/run');
const { check } = require('../src/check');
const { report } = require('../src/report');
const { explain } = require('../src/explain');
const { excerpt } = require('../src/run');
const server = require('../src/server');

const ROOT = path.join(__dirname, '..');
const REPO = path.join(ROOT, '..');
server.loadEnv(path.join(REPO, '.env'));
server.loadEnv(path.join(ROOT, '.env'));
// Data dir: host/data in a git checkout, ~/.deadline when run through npx.
const DATA = process.env.DEADLINE_DATA || (fs.existsSync(path.join(REPO, '.git')) ? path.join(ROOT, 'data') : path.join(os.homedir(), '.deadline'));
process.env.DEADLINE_DATA = DATA;

const HELP = `deadline - find out why your real-time system missed its deadline

  deadline serve   [--port 8080] [--ingest 7878] [--data DIR] [--synthetic]
  deadline analyze <run-dir> [--json]
  deadline explain <run-dir>
  deadline check   (--from <run-dir> | --target <qnx-ip>) [budgets] [--report out.html] [-- workload args]
  deadline report  <run-dir> [--compare <run-dir>] [-o report.html]
  deadline mcp     (MCP server on stdio for AI coding assistants)

budgets for check:
  --max-miss-rate <fraction>   e.g. 0 or 0.001          --p99-us <us>      p99 response time
  --jitter-p99-us <us>         p99 wake latency         --max-us <us>      worst response time
  --min-cycles <n>

check --target runs the workload on a QNX 8.0 target over ssh (root, key-based for CI):
  deadline check --target 192.168.122.10 --max-miss-rate 0 --p99-us 600 -- armctl -i -s 10
`;

function args(argv) {
  const o = { _: [], rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { o.rest = argv.slice(i + 1); break; }
    if (a.startsWith('--')) {
      const k = a.slice(2).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      o[k] = v;
    } else if (a === '-o') o.out = argv[++i];
    else o._.push(a);
  }
  return o;
}

const C = process.stdout.isTTY ? { r: '\x1b[31m', g: '\x1b[32m', b: '\x1b[1m', d: '\x1b[2m', x: '\x1b[0m' } : { r: '', g: '', b: '', d: '', x: '' };

function printSummary(s) {
  const st = s.stats;
  console.log(`${C.b}${s.label}${C.x}${s.synthetic ? ' (synthetic)' : ''}  ${s.command || ''}`);
  console.log(`  cycles ${st.cycles}  misses ${st.misses ? C.r : C.g}${st.misses} (${(st.missRate * 100).toFixed(2)}%)${C.x}  deadline ${st.deadlineUs} us`);
  console.log(`  response p50 ${st.response.p50}  p99 ${st.response.p99}  worst ${st.response.max} us   jitter p99 ${st.jitter.p99} us`);
  console.log(`  ${C.b}${s.diagnosis.summary}${C.x}`);
  for (const f of s.diagnosis.findings) {
    console.log(`\n  ${C.r}${f.title}${C.x}  ${f.misses} misses, ${f.episodes} episodes, worst ${f.worstUs} us`);
    for (const e of f.evidence) console.log(`    ${C.d}${e}${C.x}`);
    console.log(`    fix: ${f.fix.summary}`);
  }
}

function budgetsFrom(o) {
  const n = (v) => (v === undefined ? null : parseFloat(v));
  return { maxMissRate: n(o.maxMissRate), p99Us: n(o.p99Us), jitterP99Us: n(o.jitterP99Us), maxUs: n(o.maxUs), minCycles: n(o.minCycles) };
}

function runOnTarget(ip, workload, o) {
  const ssh = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'BatchMode=yes'];
  const rdir = o.remoteDir || '/data/home/root/deadline';
  const out = '/tmp/deadline/ci';
  const cmd = `cd ${rdir} && PATH=${rdir}:$PATH LD_LIBRARY_PATH=${rdir}:$LD_LIBRARY_PATH deadline-agent -l ${o.label || 'ci'} -o ${out} -- ${workload.join(' ')}`;
  console.log(`${C.d}$ ssh root@${ip} '${cmd}'${C.x}`);
  execFileSync('ssh', [...ssh, `root@${ip}`, cmd], { stdio: 'inherit' });
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'deadline-ci-'));
  execFileSync('scp', [...ssh, `root@${ip}:${out}/meta.json`, `root@${ip}:${out}/cycles.csv`, `root@${ip}:${out}/trace.txt`, local], { stdio: 'inherit' });
  return local;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = args(rest);
  if (!cmd || cmd === 'help' || o.help) return console.log(HELP);
  if (cmd === 'serve') {
    const extra = [path.join(REPO, 'samples')];
    if (o.synthetic) {
      const fx = path.join(ROOT, 'fixtures');
      if (!fs.existsSync(path.join(fx, 'synthetic-pi-off'))) {
        const { simulate } = require('../tools/synth');
        for (const pi of [false, true]) {
          const d = path.join(fx, `synthetic-${pi ? 'pi-on' : 'pi-off'}`);
          const r = simulate({ pi, seconds: 3 });
          fs.mkdirSync(d, { recursive: true });
          fs.writeFileSync(path.join(d, 'trace.txt'), r.trace);
          fs.writeFileSync(path.join(d, 'cycles.csv'), r.csv);
          fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify(r.meta, null, 2));
        }
      }
      extra.push(fx);
    }
    server.start({ port: +(o.port || 8080), ingestPort: +(o.ingest || 7878), dataDir: o.data || DATA, extraRoots: extra });
    return;
  }
  if (cmd === 'mcp') return require('../mcp/server').main();
  if (cmd === 'analyze') {
    const s = summarize(loadRun(path.resolve(o._[0] || '.')));
    if (o.json) return console.log(JSON.stringify(s, null, 2));
    return printSummary(s);
  }
  if (cmd === 'explain') {
    const run = loadRun(path.resolve(o._[0] || '.'));
    const s = summarize(run);
    const f = s.diagnosis.findings[0];
    const r = await explain(s, f, f ? excerpt(run, f.window[0] - 2e5, f.window[1] + 2e5, 120) : '');
    console.log(r.text);
    if (r.code) console.log('\n' + r.code);
    if (r.note) console.log(`\n${C.d}${r.note}${C.x}`);
    return;
  }
  if (cmd === 'report') {
    const runs = [summarize(loadRun(path.resolve(o._[0])))];
    if (o.compare) runs.push(summarize(loadRun(path.resolve(o.compare))));
    const out = o.out || 'deadline-report.html';
    fs.writeFileSync(out, report(runs));
    return console.log(`report written to ${out} (open it and print to PDF for a signed-off copy)`);
  }
  if (cmd === 'check') {
    let dir;
    if (o.from) dir = path.resolve(o.from);
    else if (o.target) dir = runOnTarget(o.target, o.rest.length ? o.rest : ['armctl', '-i', '-s', '10'], o);
    else { console.error('check needs --from <run-dir> or --target <qnx-ip>'); process.exit(2); }
    const s = summarize(loadRun(dir));
    const b = budgetsFrom(o);
    if (Object.values(b).every((v) => v == null)) { b.maxMissRate = 0; }
    const r = check(s, b);
    printSummary(s);
    console.log(`\n${C.b}timing budgets${C.x}`);
    for (const x of r.results) console.log(`  ${x.pass ? C.g + 'PASS' : C.r + 'FAIL'}${C.x}  ${x.name.padEnd(20)} ${String(x.actual).padStart(9)} ${x.unit.padEnd(2)} (limit ${x.limit} ${x.unit})`);
    if (o.report) { fs.writeFileSync(o.report, report([s], { checks: [{ label: s.label, ...r }] })); console.log(`  report: ${o.report}`); }
    if (o.json) fs.writeFileSync(o.json === true ? 'deadline-check.json' : o.json, JSON.stringify({ ...r, summary: s.diagnosis.summary, stats: s.stats }, null, 2));
    console.log(r.pass ? `\n${C.g}${C.b}deadline check passed${C.x}` : `\n${C.r}${C.b}deadline check FAILED${C.x}`);
    process.exit(r.pass ? 0 : 1);
  }
  console.log(HELP);
  process.exit(2);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
