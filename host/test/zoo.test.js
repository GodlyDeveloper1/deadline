'use strict';
// Bug zoo on SYNTHETIC traces (tools/synth.js): each broken armctl preset must get the right diagnosis.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { simulate } = require('../tools/synth');
const { loadRun, summarize } = require('../src/run');

function run(scenario) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zoo-'));
  const r = simulate({ scenario, seconds: 3 });
  fs.writeFileSync(path.join(d, 'trace.txt'), r.trace);
  fs.writeFileSync(path.join(d, 'cycles.csv'), r.csv);
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify(r.meta));
  return summarize(loadRun(d));
}

const EXPECT = { inversion: 'priority_inversion', longcs: 'long_blocking', starve: 'cpu_starvation', overrun: 'execution_overrun' };
for (const [scenario, kind] of Object.entries(EXPECT)) {
  test(`bug zoo: ${scenario} -> ${kind}`, () => {
    const s = run(scenario);
    assert.ok(s.stats.misses > 0, 'scenario must miss deadlines');
    assert.strictEqual(s.diagnosis.findings[0].kind, kind);
    const right = s.diagnosis.findings.filter((f) => f.kind === kind).reduce((a, f) => a + f.misses, 0);
    assert.strictEqual(right, s.diagnosis.missesInTrace, 'every miss attributed to the right cause');
  });
}
test('bug zoo: healthy has no misses', () => assert.strictEqual(run('healthy').stats.misses, 0));
