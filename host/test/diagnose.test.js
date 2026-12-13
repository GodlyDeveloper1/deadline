'use strict';
// Tests run on SYNTHETIC traces (tools/synth.js), not real QNX captures.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { simulate } = require('../tools/synth');
const { loadRun, summarize } = require('../src/run');
const { parseTraceprinter } = require('../src/traceparse');
const { check } = require('../src/check');

function fixture(pi, strip) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
  const r = simulate({ pi, seconds: 3 });
  fs.writeFileSync(path.join(d, 'trace.txt'), strip ? r.trace.split('\n').filter((l) => !strip.test(l)).join('\n') : r.trace);
  fs.writeFileSync(path.join(d, 'cycles.csv'), r.csv);
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify(r.meta));
  return summarize(loadRun(d));
}

test('parses traceprinter lines and unwraps 32-bit timestamps', () => {
  const t = parseTraceprinter([
    '  TRACE_CYCLES_PER_SEC:: 1000000000',
    't:0xfffffff0 CPU:00 THREAD  :THRUNNING     pid:1 tid:1',
    't:0x00000010 CPU:01 THREAD  :THREADY       pid:1 tid:2 priority:10',
    't:0x00000020 CPU:01 USREVENT:EVENT:401, d0:0x00000005 d1:0x00000078',
    't:0x00000030 CPU:01 USREVENT:EVENT:402 STR:"miss seq=5 resp_us=1200"',
  ].join('\n'));
  assert.strictEqual(t.events.length, 4);
  assert.strictEqual(Math.round(t.events[1].t), 32); // wrapped: 0xfffffff0 -> 0x1_00000010
  assert.strictEqual(t.events[1].f.priority, '10');
  assert.strictEqual(t.events[2].f.code, 401);
  assert.strictEqual(t.events[3].f.str, 'miss seq=5 resp_us=1200');
});

test('finds the priority inversion when inheritance is off', () => {
  const s = fixture(false);
  assert.ok(s.stats.misses > 0);
  const f = s.diagnosis.findings[0];
  assert.strictEqual(f.kind, 'priority_inversion');
  assert.strictEqual(f.details.owner, 'logger');
  assert.deepStrictEqual(f.details.intruders, ['hog']);
  assert.strictEqual(f.misses, s.diagnosis.missesInTrace);
});

test('still finds it from kernel events alone (no probe lock events, no meta)', () => {
  const s = fixture(false, /EVENT:40[345]/);
  assert.strictEqual(s.diagnosis.findings[0].kind, 'priority_inversion');
});

test('clean run with PTHREAD_PRIO_INHERIT passes the budget', () => {
  const s = fixture(true);
  assert.strictEqual(s.stats.misses, 0);
  assert.ok(check(s, { maxMissRate: 0, p99Us: 600 }).pass);
  assert.ok(!check(fixture(false), { maxMissRate: 0 }).pass);
});
