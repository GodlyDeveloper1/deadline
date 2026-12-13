'use strict';
// Timing budgets ("unit tests for timing"). Every budget is optional.
function check(summary, b) {
  const s = summary.stats;
  const results = [];
  const add = (name, actual, limit, unit, pass) => results.push({ name, actual, limit, unit, pass });
  if (b.maxMissRate != null) add('deadline miss rate', +(s.missRate * 100).toFixed(3), +(b.maxMissRate * 100).toFixed(3), '%', s.missRate <= b.maxMissRate);
  if (b.maxMisses != null) add('deadline misses', s.misses, b.maxMisses, '', s.misses <= b.maxMisses);
  if (b.p99Us != null) add('p99 response time', s.response.p99, b.p99Us, 'us', s.response.p99 <= b.p99Us);
  if (b.maxUs != null) add('worst response time', s.response.max, b.maxUs, 'us', s.response.max <= b.maxUs);
  if (b.jitterP99Us != null) add('p99 wake jitter', s.jitter.p99, b.jitterP99Us, 'us', s.jitter.p99 <= b.jitterP99Us);
  if (b.minCycles != null) add('cycles observed', s.cycles, b.minCycles, '', s.cycles >= b.minCycles);
  return { pass: results.every((r) => r.pass), results };
}
module.exports = { check };
