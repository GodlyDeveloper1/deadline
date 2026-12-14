// Parser for QNX traceprinter text output (QNX SDP 8.0).
// Default line format: "t:0x%08c CPU:%02C %-16Z:%-18z" followed by "key:value" args,
// e.g. "t:0x1310f052 CPU:00 THREAD  :THRUNNING     pid:1 tid:1".
// Timestamps are the low 32 bits of ClockCycles(); CONTROL:TIME events carry the
// high bits. We unwrap to a 64-bit cycle count and convert to nanoseconds.
'use strict';

const LINE = /^t:0x([0-9a-fA-F]+)\s+CPU:\s*(\d+)\s+([A-Z_]+)\s*:\s*(\S*)(.*)$/;
const KV = /([A-Za-z_][\w()]*):("([^"]*)"|\S+)/g;
const TWO32 = 4294967296n;

function num(v) {
  if (v == null) return undefined;
  const s = String(v).replace(/[,;]$/, '');
  if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16);
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  return undefined;
}

function parseArgs(rest, into) {
  KV.lastIndex = 0;
  let m;
  while ((m = KV.exec(rest))) {
    const k = m[1];
    const v = m[3] !== undefined ? m[3] : m[2].replace(/[,;]$/, '');
    into[k] = v;
  }
  return into;
}

/**
 * @param {string} text traceprinter output
 * @param {{cyclesPerSec?: number}} opts
 * @returns {{header: object, cps: number, events: Array, warnings: string[]}}
 */
function parseTraceprinter(text, opts = {}) {
  const header = {};
  const events = [];
  const warnings = [];
  let msb = null;         // high 32 bits from CONTROL:TIME
  let lastLow = null;
  let hi = 0n;
  let last = null;
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    if (!raw) continue;
    const h = raw.match(/^\s*([A-Z_]+)::\s*(.*)$/);
    if (h) { header[h[1]] = h[2].trim(); continue; }
    const m = raw.match(LINE);
    if (!m) {
      // Continuation line: "                      name:proc/boot/armctl"
      if (last && /^\s+\S+:/.test(raw)) parseArgs(raw, last.f);
      continue;
    }
    const low = BigInt('0x' + m[1]);
    const cls = m[3];
    let ev = m[4];
    let rest = m[5] || '';
    if (cls === 'CONTROL' && ev === 'TIME') {
      const f = parseArgs(rest, {});
      const ms = num(f.msb);
      if (ms !== undefined) { msb = BigInt(ms); hi = msb * TWO32; }
    }
    let cyc;
    if (low > 0xffffffffn) {
      cyc = low; // QNX 8.0 traceprinter prints the full 64-bit ClockCycles value
    } else {
      if (lastLow !== null && low < lastLow && lastLow - low > 0x80000000n) hi += TWO32; // 32-bit wrap
      lastLow = low;
      cyc = hi + low;
    }
    const f = {};
    // "INT_ENTR:0x0000000c (12)  IP:0x..." -> event is the vector
    if (cls.startsWith('INT') && cls !== 'INTERRUPT') { f.vector = num(ev); }
    // QNX 8: "INTERRUPT :INT_DELIVER intr_id:0x80010000(2147549184)"
    if (cls === 'INTERRUPT') { const m = rest.match(/intr_id:(0x[0-9a-fA-F]+)/); if (m) f.vector = num(m[1]); }
    // "USREVENT:EVENT:401, d0:0x.. d1:0x.." or "USREVENT:EVENT:402 STR:\"...\""
    if (cls === 'USREVENT' || cls === 'USER') {
      const full = ev + rest;
      const c = full.match(/EVENT:\s*(\d+)/);
      if (c) f.code = parseInt(c[1], 10);
      const s = full.match(/STR:\s*"(.*)"/);
      if (s) f.str = s[1];
      ev = 'USER';
      rest = full.replace(/STR:\s*".*"/, '');
    }
    parseArgs(rest, f);
    last = { cyc, cpu: parseInt(m[2], 10), cls: cls.trim(), ev, f };
    events.push(last);
  }
  const cpsKey = Object.keys(header).find((k) => /CYCLES_PER_SEC/.test(k));
  let cps = Number(cpsKey ? header[cpsKey] : 0) || opts.cyclesPerSec || 0;
  if (!cps) { warnings.push('CYCLES_PER_SEC missing; assuming 1 GHz'); cps = 1e9; }
  const t0 = events.length ? events[0].cyc : 0n;
  const scale = 1e9 / cps;
  for (const e of events) {
    e.t = Number(e.cyc - t0) * scale; // ns from the start of the trace
    delete e.cyc;
  }
  if (!events.length) warnings.push('no trace events recognised');
  return { header, cps, t0Cycles: String(t0), events, warnings };
}

module.exports = { parseTraceprinter, num };
