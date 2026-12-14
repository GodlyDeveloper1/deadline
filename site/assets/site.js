(() => {
  'use strict';
  const nav = document.getElementById('nav');
  const hero = document.querySelector('.hero, .page-hero:not(.dark)');
  if (hero) document.body.classList.add('on-red');
  const onScroll = () => {
    const limit = hero ? hero.offsetTop + hero.offsetHeight - 70 : 10;
    nav.classList.toggle('solid', window.scrollY > (document.querySelector('.hero') ? limit : 10) || document.body.classList.contains('paper'));
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
  document.getElementById('menu').onclick = () => nav.classList.toggle('open');

  // reveal on scroll
  const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }), { threshold: 0.15 });
  document.querySelectorAll('.reveal').forEach((el) => io.observe(el));

  // ---- hero: 2,000,000 events collapse to the one that matters
  const cv = document.getElementById('field');
  if (cv) {
    const g = cv.getContext('2d');
    const lines = [...document.querySelectorAll('.hero .lines .line')];
    const counter = document.getElementById('count');
    const LANES = 22;
    let ticks = [], W = 0, H = 0, target;
    const rnd = (() => { let s = 42; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
    function build() {
      const dpr = window.devicePixelRatio || 1;
      W = cv.clientWidth; H = cv.clientHeight;
      cv.width = W * dpr; cv.height = H * dpr;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      ticks = [];
      const n = Math.min(9000, Math.floor((W * H) / 120));
      for (let i = 0; i < n; i++) ticks.push({ x: rnd() * W, lane: Math.floor(rnd() * LANES), w: 1 + rnd() * (rnd() < 0.08 ? 18 : 3), a: 0.25 + rnd() * 0.6 });
      target = { lane: Math.floor(LANES * 0.4), x: W * (W < 700 ? 0.06 : 0.38) };
    }
    function draw(p) {
      g.clearRect(0, 0, W, H);
      const top = H * 0.1, lh = (H * 0.36) / LANES;
      const fade = Math.max(0, 1 - Math.max(0, p - 0.3) / 0.35); // events dissolve
      g.fillStyle = '#0C0C0B';
      for (const t of ticks) {
        const a = t.a * (0.1 + 0.9 * fade);
        if (a < 0.02) continue;
        g.globalAlpha = a;
        g.fillRect(t.x, top + t.lane * lh + 2, t.w, lh - 4);
      }
      g.globalAlpha = 1;
      // the one that matters
      const q = Math.max(0, Math.min(1, (p - 0.45) / 0.3));
      if (q > 0) {
        const y = top + target.lane * lh;
        const w = W * 0.28 * q;
        g.fillStyle = '#0C0C0B';
        g.fillRect(target.x, y - lh * 0.6, w, lh * 2.2);
        g.fillStyle = '#FF3B1F';
        g.font = `600 ${Math.max(12, Math.min(16, W / 80))}px "IBM Plex Mono", monospace`;
        if (q > 0.55) {
          g.fillText('ctl  MUTEX  72.57 ms', target.x + 14, y + lh * 0.75);
          g.fillStyle = '#0C0C0B';
          g.fillRect(target.x, y + lh * 1.8, 2, lh * 1.6);
          g.font = `500 ${Math.max(12, Math.min(15, W / 90))}px "IBM Plex Mono", monospace`;
          g.fillText('priority inversion · logger (10) preempted by hog (30)', target.x + 10, y + lh * 3.3);
        }
      }
    }
    function update() {
      const r = cv.parentElement.parentElement.getBoundingClientRect();
      const p = Math.max(0, Math.min(1, -r.top / (r.height - window.innerHeight)));
      const idx = p < 0.3 ? 0 : p < 0.62 ? 1 : 2;
      lines.forEach((l, i) => { l.classList.toggle('show', i === idx); l.classList.toggle('gone', i < idx); });
      const n = p < 0.3 ? 2000000 : Math.max(1, Math.round(2000000 * Math.pow(1 - Math.min(1, (p - 0.3) / 0.4), 3)));
      counter.textContent = n.toLocaleString('en-US');
      draw(p);
    }
    build(); update();
    window.addEventListener('resize', () => { build(); update(); });
    window.addEventListener('scroll', () => requestAnimationFrame(update), { passive: true });
  }

  // ---- oscilloscope: jitter goes flat
  const scope = document.getElementById('scope-path');
  if (scope) {
    const N = 160;
    const noise = Array.from({ length: N }, (_, i) => (Math.sin(i * 1.7) * 0.5 + Math.sin(i * 0.37) * 0.3 + (i % 23 === 7 || i % 31 === 4 ? 2.6 : 0)));
    const sec = scope.closest('.sec');
    const set = (k) => {
      let d = '';
      for (let i = 0; i < N; i++) {
        const x = (i / (N - 1)) * 600;
        const y = 110 - noise[i] * 34 * (1 - k) - (i % 2 ? 3 : -3) * (1 - k) * 0.6;
        d += (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
      }
      scope.setAttribute('d', d);
      const lbl = document.getElementById('scope-state');
      if (lbl) lbl.textContent = k > 0.95 ? 'PTHREAD_PRIO_INHERIT' : 'PTHREAD_PRIO_NONE';
    };
    const tick = () => {
      const r = sec.getBoundingClientRect();
      const p = Math.max(0, Math.min(1, (window.innerHeight * 0.75 - r.top) / (r.height * 0.7)));
      set(Math.max(0, Math.min(1, (p - 0.25) / 0.5)));
    };
    tick();
    window.addEventListener('scroll', () => requestAnimationFrame(tick), { passive: true });
  }

  // ---- terminal: deadline check FAIL then PASS
  const term = document.getElementById('term');
  if (term) {
    const script = JSON.parse(term.dataset.script);
    let started = false;
    new IntersectionObserver((es) => {
      if (!es[0].isIntersecting || started) return;
      started = true;
      let i = 0;
      const next = () => {
        if (i >= script.length) return;
        const [html, delay] = script[i++];
        term.insertAdjacentHTML('beforeend', html + '\n');
        setTimeout(next, delay);
      };
      next();
    }, { threshold: 0.4 }).observe(term);
  }

  // ---- bug zoo: live results from the same runs the demo opens
  const zoo = document.getElementById('zoo-grid');
  if (zoo) {
    const NAMES = { priority_inversion: 'priority inversion', long_blocking: 'long blocking', cpu_starvation: 'CPU starvation', execution_overrun: 'execution overrun', interrupt_storm: 'interrupt storm', late_release: 'late release' };
    fetch('/zoo.json').then((r) => r.json()).then((runs) => {
      let synthetic = false;
      zoo.querySelectorAll('[data-scn]').forEach((card) => {
        const r = runs.find((x) => (x.scenario || x.id) === card.dataset.scn) || runs.find((x) => (x.scenario || x.id).includes(card.dataset.scn));
        if (!r) return;
        synthetic = synthetic || r.synthetic;
        card.href = '/app/#run=' + encodeURIComponent(r.id);
        card.querySelector('.res').innerHTML = r.misses
          ? `<b>${r.misses.toLocaleString('en-US')}</b>missed deadlines<br><span class="tick">diagnosed: ${NAMES[r.top] || r.top}</span>`
          : `<b>0</b>missed deadlines<br><span class="tick">p99 ${r.p99} µs</span>`;
      });
      document.getElementById('zoo-note').textContent = synthetic ? 'Showing simulated runs until the QNX 8.0 captures are published.' : 'Real captures from QNX OS 8.0.0 (x86_64, QEMU), 14 Dec 2026. Re-verified daily in CI.';
    }).catch(() => {});
  }

  // ---- docs: highlight the section in view
  const toc = document.querySelectorAll('.toc nav a');
  if (toc.length) {
    const hs = [...toc].map((a) => document.getElementById(a.getAttribute('href').slice(1))).filter(Boolean);
    window.addEventListener('scroll', () => {
      let cur = hs[0];
      for (const h of hs) if (h.getBoundingClientRect().top < 140) cur = h;
      toc.forEach((a) => a.classList.toggle('on', cur && a.getAttribute('href') === '#' + cur.id));
    }, { passive: true });
  }
})();
