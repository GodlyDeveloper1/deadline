'use strict';
// "Explain" - turns a diagnosis into a plain-English root cause and the exact code
// change. Uses an LLM when a key is configured in .env (ANTHROPIC_API_KEY or
// OPENAI_API_KEY); otherwise falls back to a deterministic explanation built from
// the same evidence, so the feature works offline and in CI.

function promptFor(summary, finding, windowText) {
  return [
    'You are a QNX Neutrino real-time systems expert. A deadline-monitoring tool captured a QNX 8.0 kernel event trace',
    'around missed deadlines and produced the structured diagnosis below. Explain the root cause in plain English for a',
    'developer (4-6 sentences, name the threads, priorities and timings), then give the exact code change as a unified diff',
    'or C snippet, then one sentence on how to verify the fix with deadline check. Do not invent facts not in the evidence.',
    '',
    `Workload: ${summary.task} (${summary.command || ''}), period ${summary.periodUs} us, deadline ${summary.deadlineUs} us, OS ${summary.os ? summary.os.sysname + ' ' + summary.os.release : 'QNX'}`,
    `Timing: ${summary.stats.misses} misses of ${summary.stats.cycles} cycles, p99 response ${summary.stats.response.p99} us, worst ${summary.stats.response.max} us`,
    `Diagnosis: ${summary.diagnosis.summary}`,
    `Finding: ${finding.title} (${finding.misses} misses, ${finding.episodes} episodes, worst ${finding.worstUs} us)`,
    'Evidence:', ...finding.evidence.map((e) => '  ' + e),
    `Threads: ${finding.threads.map((t) => `${t.name}${t.prio != null ? ' prio ' + t.prio : ''}`).join(', ')}`,
    `Suggested fix: ${finding.fix.summary}`,
    '',
    'Kernel events in the worst episode (traceprinter excerpt):',
    windowText || '(not included)',
  ].join('\n');
}

function offline(summary, finding) {
  if (!finding) return { source: 'offline', text: `${summary.diagnosis.summary} Nothing to fix: the deadline was met on every captured cycle.` };
  const d = finding.details || {};
  let text;
  if (finding.kind === 'priority_inversion') {
    text = `${d.target} (priority ${d.targetPrio}) runs every ${summary.periodUs} us and must finish within ${summary.deadlineUs} us. ` +
      `It shares a mutex with ${d.owner} (priority ${d.ownerPrio}). When ${d.owner} holds that mutex and ${d.intruders.join(', ')} ` +
      `(priority ${d.intruderPrios.join(', ')}) becomes ready, ${d.intruders[0]} preempts ${d.owner} because it has the higher priority. ` +
      `${d.target} then blocks on the mutex and cannot run until ${d.intruders[0]} finishes its burst and ${d.owner} releases the lock, ` +
      `so a ${d.targetPrio}-priority thread ends up waiting on a ${d.intruderPrios[0]}-priority one. That is a priority inversion, and it ` +
      `explains ${finding.misses} missed deadlines here (worst response ${finding.worstUs} us). The mutex was created with ` +
      'PTHREAD_PRIO_NONE, which turns off QNX\'s default priority inheritance.';
  } else {
    text = `${finding.title}: ${finding.fix.summary} Evidence: ${finding.evidence.join('; ')}.`;
  }
  return {
    source: 'offline', text,
    code: finding.kind === 'priority_inversion'
      ? '--- a/target/src/armctl.c\n+++ b/target/src/armctl.c\n-    int proto = cfg.inherit ? PTHREAD_PRIO_INHERIT : PTHREAD_PRIO_NONE;\n+    int proto = PTHREAD_PRIO_INHERIT; /* QNX default: boost the owner to the waiter\'s priority */\n     int rc = pthread_mutexattr_setprotocol(&ma, proto);'
      : finding.fix.code,
    verify: `deadline check --max-miss-rate 0 --p99-us ${Math.round(summary.deadlineUs * 0.6)} -- armctl -i`,
  };
}

async function explain(summary, finding, windowText) {
  const env = typeof process !== 'undefined' && process.env ? process.env : {};
  const prompt = promptFor(summary, finding || { title: 'none', evidence: [], threads: [], fix: { summary: '' }, misses: 0, episodes: 0, worstUs: 0 }, windowText);
  try {
    if (!finding) return offline(summary, null);
    if (env.ANTHROPIC_API_KEY) {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: env.DEADLINE_MODEL || 'claude-sonnet-5-5', max_tokens: 900, messages: [{ role: 'user', content: prompt }] }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ? j.error.message : r.statusText);
      return { source: 'anthropic', text: j.content.map((c) => c.text || '').join('') };
    }
    if (env.OPENAI_API_KEY) {
      const r = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.OPENAI_API_KEY}` },
        body: JSON.stringify({ model: env.DEADLINE_MODEL || 'gpt-4o-mini', messages: [{ role: 'user', content: prompt }] }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ? j.error.message : r.statusText);
      return { source: 'openai', text: j.choices[0].message.content };
    }
  } catch (e) {
    const o = offline(summary, finding);
    o.note = `LLM unavailable (${e.message}); showing the built-in explanation.`;
    return o;
  }
  return offline(summary, finding);
}

module.exports = { explain, promptFor };
