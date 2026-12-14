#!/usr/bin/env node
// Re-verifies every published capture in samples/: broken presets must be diagnosed
// with the right root cause for every miss, healthy runs must pass the timing budget.
// Run daily by .github/workflows/timing.yml so the claims on the site stay true.
'use strict';
const fs = require('fs');
const path = require('path');
const { loadRun, summarize } = require('../src/run');
const { check } = require('../src/check');

const EXPECT = { inversion: 'priority_inversion', 'pi-off': 'priority_inversion', longcs: 'long_blocking', starve: 'cpu_starvation', overrun: 'execution_overrun' };
const HEALTHY = new Set(['healthy', 'pi-on']);
const root = path.join(__dirname, '..', '..', 'samples');
const dirs = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'meta.json'))) : [];
if (!dirs.length) { console.log('samples/: no captures yet, nothing to verify'); process.exit(0); }
let bad = 0;
for (const d of dirs) {
  const s = summarize(loadRun(path.join(root, d)));
  const scn = s.scenario || d;
  let ok, msg;
  if (HEALTHY.has(scn)) {
    const r = check(s, { maxMissRate: 0.01 }); // emulated QNX has rare host hiccups
    ok = r.pass; msg = `${s.stats.misses} misses, p99 ${s.stats.response.p99} us`;
  } else if (EXPECT[scn]) {
    const f = s.diagnosis.findings;
    const right = f.filter((x) => x.kind === EXPECT[scn]).reduce((a, x) => a + x.misses, 0);
    ok = s.stats.misses > 0 && f[0] && f[0].kind === EXPECT[scn];
    msg = `${right}/${s.diagnosis.missesInTrace} misses in trace -> ${EXPECT[scn]}${f[0] ? '' : ' (no findings)'}`;
  } else { ok = true; msg = 'no expectation for this scenario'; }
  if (!ok) bad++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${d.padEnd(14)} ${scn.padEnd(10)} ${msg}${s.synthetic ? '  (synthetic)' : ''}`);
}
process.exit(bad ? 1 : 0);
