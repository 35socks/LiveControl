/* mixer-core.js — the fader console shared by /mixer and canvas Mixer widgets.
 *
 *   LCMixer.load()            → Promise<mixer> (shared by every console on the page)
 *   LCMixer.dispatch(event)   → feed it "mixer" WebSocket events
 *   LCMixer.create(root, opts)→ a console instance
 *
 * A console shows "strips":
 *   send:<trackKey>  a track's send into the selected +RETURN (in-ear) return
 *   param:<key>      a parameter of a device named with +CONTROL in Live
 *                    (fader, on/off switch, or a choice button)
 *
 * Faders move relative to where you grab them, so a stray tap never jumps a
 * level. A big drag-scroller sits along the scroll axis for stage use.
 */
(() => {
  'use strict';

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const liveColor = (n) => Number.isFinite(n) ? '#' + (n & 0xffffff).toString(16).padStart(6, '0') : null;
  const clamp01 = (f) => Math.min(1, Math.max(0, f));

  let shared = null;   // Promise<mixer>
  let data = null;     // the resolved mixer
  const instances = new Set();

  function load(force = false) {
    if (shared && !force) return shared;
    const p = (async () => {
      const res = await fetch('/api/mixer');
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.ok) throw new Error(d.error || 'Could not load the mixer');
      data = d.mixer;
      data.controls = data.controls || [];
      return data;
    })();
    shared = p;
    p.catch(() => { if (shared === p) { shared = null; } });
    return p;
  }

  /* ── Level meters ───────────────────────────────────────────────────────
   * Their own "/meters" socket, open only while a console is on the page;
   * the server reads levels from Live only while someone is connected. */
  const meterLevels = new Map();   // strip key → { target, shown, at }
  let meterWs = null, meterRetry = null, meterRaf = 0, lastFrame = 0;

  function meterConnect() {
    if (meterWs || !instances.size) return;
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/meters`);
    meterWs = ws;
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.type !== 'meters' || !msg.payload) return;
      const now = performance.now();
      for (const [key, v] of Object.entries(msg.payload)) {
        const s = meterLevels.get(key) || { shown: 0 };
        s.target = Math.min(1, Math.max(0, Number(v) || 0));
        s.at = now;
        meterLevels.set(key, s);
      }
    };
    ws.onclose = () => {
      if (meterWs === ws) meterWs = null;
      clearTimeout(meterRetry);
      if (instances.size) meterRetry = setTimeout(meterConnect, 2000);
    };
    ws.onerror = () => ws.close();
    if (!meterRaf) meterRaf = requestAnimationFrame(meterFrame);
  }

  function meterDisconnect() {
    clearTimeout(meterRetry);
    const ws = meterWs;
    meterWs = null;
    if (ws) { ws.onclose = null; ws.close(); }
    meterLevels.clear();
  }

  // Quick rise, smooth fall (like a hardware meter); no data for a moment → falls to zero.
  function meterFrame(t) {
    meterRaf = instances.size ? requestAnimationFrame(meterFrame) : 0;
    const dt = Math.min(0.1, (t - (lastFrame || t)) / 1000);
    lastFrame = t;
    for (const s of meterLevels.values()) {
      const target = t - s.at > 1500 ? 0 : s.target;
      s.shown = target >= s.shown ? target : Math.max(target, s.shown - dt * 1.6);
    }
    instances.forEach((i) => i.paintMeters());
  }

  function findObj(id, returnIndex) {
    if (!data) return null;
    if (id.startsWith('send:')) return data.tracks.find((t) => t.key === id.slice(5))?.sends[returnIndex] || null;
    return data.controls.flatMap((c) => c.params).find((p) => p.key === id.slice(6)) || null;
  }

  function dispatch(evt) {
    if (!evt) return;
    if (evt.type === 'reset') {
      shared = null; data = null;
      instances.forEach((i) => i.reload());
      return;
    }
    const id = evt.type === 'send' ? `send:${evt.key}` : evt.type === 'param' ? `param:${evt.key}` : null;
    if (!id) return;
    const ri = evt.type === 'send' ? evt.returnIndex : null;
    const obj = findObj(id, ri);
    if (!obj) return;
    // While someone drags this control on this page, echoes don't pull it back.
    const mine = [...instances].some((i) => i.isMoving(id, ri)) || (paramMoving.get(id) || 0) > Date.now();
    if (!mine) obj.value = evt.value;
    if (evt.display) obj.display = evt.display;
    instances.forEach((i) => i.refresh(id, ri));
    if (evt.type === 'param') paramSubs.get(evt.key)?.forEach((fn) => { try { fn(obj, mine); } catch (e) { console.error(e); } });
  }

  /* ── Plugin parameters for controls-ui.js (knobs, switches…) ───────────── */
  const paramSubs = new Map();     // param key → Set(fn(obj, mine))
  const paramMoving = new Map();   // "param:<key>" → until
  const paramTimers = new Map();   // param key → { timer, value }

  function watchParam(key, fn) {
    if (!paramSubs.has(key)) paramSubs.set(key, new Set());
    paramSubs.get(key).add(fn);
    return () => paramSubs.get(key)?.delete(fn);
  }

  function findParam(key) {
    for (const c of data?.controls || []) {
      const p = c.params.find((x) => x.key === key);
      if (p) return { control: c, param: p };
    }
    return null;
  }

  // Set a +CONTROL parameter: updates the local copy (and every widget on
  // this page showing it) at once, sends to Live at most every 50 ms.
  function setParam(key, value, { now = false } = {}) {
    const found = findParam(key);
    if (!found) return;
    const p = found.param;
    p.value = Math.min(p.max, Math.max(p.min, value));
    p.display = null;
    paramMoving.set(`param:${key}`, Date.now() + 700);
    instances.forEach((i) => i.refresh(`param:${key}`, null));
    paramSubs.get(key)?.forEach((fn) => { try { fn(p, true); } catch (e) { console.error(e); } });
    const slot = paramTimers.get(key) || {};
    slot.value = p.value;
    const flush = () => { clearTimeout(slot.timer); slot.timer = null; paramTimers.delete(key); post('/api/mixer/param', { key, value: slot.value }); };
    if (now) { flush(); return; }
    if (!slot.timer) { slot.timer = setTimeout(flush, 50); paramTimers.set(key, slot); }
  }

  function post(path, body) {
    return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then((r) => r.json()).then((d) => { if (!d.ok) throw new Error(d.error || 'Could not change it'); })
      .catch((e) => toast(e.message || 'Could not reach LiveControl'));
  }

  function toast(text) {
    const box = document.getElementById('toast-container');
    if (!box) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    box.appendChild(el);
    setTimeout(() => { el.classList.add('toast--out'); setTimeout(() => el.remove(), 200); }, 3000);
  }

  function kindOf(p) {
    if (!p.quantized) return 'fader';
    if (p.items?.length === 2 || (p.min === 0 && p.max === 1)) return 'toggle';
    return 'choice';
  }

  /**
   * opts:
   *   returnIndex  which +RETURN the send strips show
   *   items        null = every send strip; else ["send:<key>", "param:<key>", …] in order
   *   view         'sends' (default) | 'controls' (every +CONTROL parameter)
   *   layout       'auto' | 'console' (vertical faders) | 'rows' (horizontal faders)
   *   isRows       () => bool, for layout 'auto' (default: narrower than 320 px)
   *   locked       bool
   *   empty        HTML shown when there is nothing to show
   *   compact      smaller heads/feet (canvas widgets)
   */
  function create(root, opts = {}) {
    const o = { returnIndex: null, items: null, view: 'sends', layout: 'auto', locked: false, empty: 'Nothing to show', compact: false, ...opts };
    root.classList.add('lcmx');
    root.classList.toggle('lcmx--compact', !!o.compact);
    root.innerHTML = `<div class="mx-console" aria-label="Mixer"></div>
      <div class="mx-scroller hidden" aria-hidden="true"><div class="mx-scroller-thumb"><span></span><span></span><span></span></div></div>
      <div class="lcmx-empty hidden"></div>`;
    const consoleEl = root.querySelector('.mx-console');
    const scroller = root.querySelector('.mx-scroller');
    const thumb = root.querySelector('.mx-scroller-thumb');
    const emptyEl = root.querySelector('.lcmx-empty');
    const strips = new Map();     // id → entry
    const moving = new Map();     // id → until
    let rows = false;
    let destroyed = false;

    const isRows = () => o.layout === 'rows' || (o.layout === 'auto' && (o.isRows ? o.isRows() : root.clientWidth < 320));

    function models() {
      if (!data) return [];
      const out = [];
      const sendModel = (t) => {
        const send = t.sends[o.returnIndex];
        if (!send) return null;
        return {
          id: `send:${t.key}`, kind: 'fader', obj: send, min: data.min, max: data.max, scaled: true,
          name: t.name, color: t.color, guide: t.isGuide, group: t.isGroup, inGroup: t.inGroup,
          tag: t.isGuide && t.members?.length > 1 ? `${t.members.length} tracks` : t.isGroup ? 'Group' : '',
          title: t.isGuide && t.members?.length ? `Guide: ${t.members.join(', ')}` : t.name,
          send: (value) => post('/api/mixer/send', { track: t.key, returnIndex: o.returnIndex, value }),
        };
      };
      const paramModel = (c, p) => ({
        id: `param:${p.key}`, kind: kindOf(p), obj: p, min: p.min, max: p.max, items: p.items,
        name: p.name, sub: c.track || c.device, color: c.color, tag: c.device, control: true,
        title: `${c.track} · ${c.device} · ${p.name}`,
        send: (value) => setParam(p.key, value, { now: true }),
      });
      if (o.view === 'controls') {
        for (const c of data.controls) for (const p of c.params) out.push(paramModel(c, p));
        return out;
      }
      if (!o.items) {
        for (const t of data.tracks) { const m = sendModel(t); if (m) out.push(m); }
        return out;
      }
      for (const id of o.items) {
        if (id.startsWith('send:')) {
          const t = data.tracks.find((x) => x.key === id.slice(5));
          const m = t && sendModel(t);
          if (m) out.push(m);
        } else if (id.startsWith('param:')) {
          for (const c of data.controls) {
            const p = c.params.find((x) => x.key === id.slice(6));
            if (p) out.push(paramModel(c, p));
          }
        }
      }
      return out;
    }

    function render() {
      if (destroyed) return;
      strips.clear();
      rows = isRows();
      consoleEl.classList.toggle('is-rows', rows);
      const list = models();
      emptyEl.innerHTML = o.empty;
      emptyEl.classList.toggle('hidden', list.length > 0);
      const frag = document.createDocumentFragment();
      const scale = (data?.scale || []).filter((t) => t.label);
      const toFracSend = (v) => clamp01((v - data.min) / Math.max(1e-9, data.max - data.min));
      if (scale.length && list.some((m) => m.scaled) && !o.compact) {
        const gutter = document.createElement('div');
        gutter.className = 'mx-scale';
        gutter.setAttribute('aria-hidden', 'true');
        gutter.innerHTML = `<div class="mx-scale-track">${scale.map((t) =>
          `<span class="mx-scale-tick" style="bottom:${toFracSend(t.value) * 100}%">${esc(t.label.replace(/\s*dB$/i, ''))}</span>`).join('')}</div>`;
        frag.appendChild(gutter);
      }
      const ticks = scale.map((t) => `<span style="bottom:${toFracSend(t.value) * 100}%"></span>`).join('');
      for (const m of list) {
        const el = document.createElement('section');
        el.className = `mx-strip mx-strip--${m.kind}${m.guide ? ' is-guide' : ''}${m.group ? ' is-group' : ''}${m.inGroup ? ' in-group' : ''}${m.control ? ' is-control' : ''}`;
        const color = liveColor(m.color);
        if (color) el.style.setProperty('--tc', color);
        el.title = m.title;
        const head = `<div class="mx-strip-head">
            <span class="mx-cap"></span>
            <div class="mx-name">${m.guide ? '<i class="fa-solid fa-headset" aria-hidden="true"></i>' : m.control ? '<i class="fa-solid fa-sliders" aria-hidden="true"></i>' : ''}${esc(m.name)}</div>
            ${m.sub ? `<span class="mx-tag">${esc(m.sub)}</span>` : m.tag ? `<span class="mx-tag">${esc(m.tag)}</span>` : ''}
          </div>`;
        let body;
        if (m.kind === 'fader') {
          body = `<div class="mx-fader" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="100" aria-label="${esc(m.title)}">
              ${m.scaled ? `<div class="mx-fader-ticks">${ticks}</div>` : ''}
              ${m.id.startsWith('send:') ? '<div class="mx-meter" aria-hidden="true"><div class="mx-meter-fill"></div></div>' : ''}
              <div class="mx-fader-track"><div class="mx-fader-fill"></div></div>
              <div class="mx-thumb"></div>
            </div>`;
        } else if (m.kind === 'toggle') {
          body = `<button class="mx-switch" type="button" role="switch" aria-checked="false" aria-label="${esc(m.title)}"><span class="mx-switch-knob"></span></button>`;
        } else {
          body = `<button class="mx-choice" type="button" aria-label="${esc(m.title)}"></button>`;
        }
        el.innerHTML = `${head}${body}<div class="mx-strip-foot"><span class="mx-val"></span></div>`;
        // Tap a track's name → its channel view (send + plugins).
        if (o.onOpen && m.id.startsWith('send:')) {
          const hd = el.querySelector('.mx-strip-head');
          hd.classList.add('is-tappable');
          hd.setAttribute('role', 'button');
          hd.tabIndex = 0;
          const fx = data.controls.filter((c) => c.trackKey === m.id.slice(5)).length;
          if (fx) hd.insertAdjacentHTML('beforeend', `<span class="mx-fx-badge" title="${fx} plugin control${fx > 1 ? 's' : ''}">FX</span>`);
          const open = () => o.onOpen(m.id.slice(5));
          hd.addEventListener('click', open);
          hd.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
        }
        frag.appendChild(el);
        const entry = {
          m, el, val: el.querySelector('.mx-val'),
          fader: el.querySelector('.mx-fader'), fill: el.querySelector('.mx-fader-fill'), thumb: el.querySelector('.mx-thumb'),
          sw: el.querySelector('.mx-switch'), choice: el.querySelector('.mx-choice'),
          meter: el.querySelector('.mx-meter-fill'), meterKey: m.id.startsWith('send:') ? m.id.slice(5) : null, meterShown: -1,
        };
        strips.set(m.id, entry);
        bind(entry);
        paint(entry);
      }
      consoleEl.replaceChildren(frag);
      applyLock();
      requestAnimationFrame(updateScroller);
    }

    const frac = (m, v) => clamp01((v - m.min) / Math.max(1e-9, m.max - m.min));
    const valueAt = (m, f) => m.min + clamp01(f) * (m.max - m.min);
    const fallback = (m, v) => m.kind === 'fader' ? `${Math.round(frac(m, v) * 100)}%` : (m.items?.[Math.round(v)] ?? String(Math.round(v)));

    function paint(entry, override = null) {
      const { m } = entry;
      const v = override ?? m.obj.value;
      if (m.kind === 'fader') {
        const pct = `${frac(m, v) * 100}%`;
        if (rows) {
          entry.fill.style.height = ''; entry.fill.style.width = pct;
          entry.thumb.style.bottom = ''; entry.thumb.style.left = pct;
        } else {
          entry.fill.style.width = ''; entry.fill.style.height = pct;
          entry.thumb.style.left = ''; entry.thumb.style.bottom = pct;
        }
        entry.fader.setAttribute('aria-valuenow', String(Math.round(frac(m, v) * 100)));
      } else if (m.kind === 'toggle') {
        const on = v >= (m.min + m.max) / 2;
        entry.sw.setAttribute('aria-checked', String(on));
        entry.el.classList.toggle('is-on', on);
      } else {
        entry.choice.textContent = m.items?.[Math.round(v)] ?? String(Math.round(v));
      }
      const text = (override == null && m.obj.display) || fallback(m, v);
      entry.val.textContent = text;
      entry.fader?.setAttribute('aria-valuetext', text);
    }

    function bind(entry) {
      const { m } = entry;
      const mark = () => {
        moving.set(m.id, Date.now() + 700);
        entry.el.classList.add('is-moving');
        setTimeout(() => { if ((moving.get(m.id) || 0) <= Date.now()) entry.el.classList.remove('is-moving'); }, 750);
      };
      if (m.kind === 'toggle') {
        entry.sw.addEventListener('click', () => {
          if (o.locked) return;
          const on = m.obj.value >= (m.min + m.max) / 2;
          m.obj.value = on ? m.min : m.max;
          m.obj.display = null;
          mark(); paint(entry); m.send(m.obj.value);
        });
        return;
      }
      if (m.kind === 'choice') {
        entry.choice.addEventListener('click', () => {
          if (o.locked) return;
          const n = Math.round(m.obj.value) + 1;
          m.obj.value = n > m.max ? m.min : n;
          m.obj.display = null;
          mark(); paint(entry); m.send(m.obj.value);
        });
        return;
      }
      const fader = entry.fader;
      let timer = null, pending = null;
      const flush = () => {
        clearTimeout(timer); timer = null;
        if (pending == null) return;
        const v = pending; pending = null;
        m.send(v);
      };
      const setFrac = (f, now = false) => {
        const v = valueAt(m, f);
        moving.set(m.id, Date.now() + 700);
        entry.el.classList.add('is-moving');
        m.obj.value = v;
        paint(entry, v);
        pending = v;
        if (now) flush(); else if (!timer) timer = setTimeout(flush, 50);
      };
      const settle = () => { flush(); mark(); };
      let drag = null;
      fader.addEventListener('pointerdown', (e) => {
        if (o.locked || (e.pointerType === 'mouse' && e.button !== 0)) return;
        e.preventDefault();
        e.stopPropagation();
        fader.focus({ preventScroll: true });
        const rect = fader.getBoundingClientRect();
        drag = { id: e.pointerId, h: rows, start: rows ? e.clientX : e.clientY, len: rows ? rect.width : rect.height, f: frac(m, m.obj.value) };
        fader.setPointerCapture(e.pointerId);
      });
      fader.addEventListener('pointermove', (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const delta = drag.h ? e.clientX - drag.start : drag.start - e.clientY;
        setFrac(drag.f + (delta / Math.max(40, drag.len)) * (e.shiftKey ? 0.25 : 1));
      });
      const end = (e) => { if (drag && e.pointerId === drag.id) { drag = null; settle(); } };
      fader.addEventListener('pointerup', end);
      fader.addEventListener('pointercancel', end);
      fader.addEventListener('keydown', (e) => {
        if (o.locked) return;
        const step = { ArrowUp: 0.02, ArrowRight: 0.02, ArrowDown: -0.02, ArrowLeft: -0.02, PageUp: 0.1, PageDown: -0.1 }[e.key];
        if (step == null) return;
        e.preventDefault();
        setFrac(frac(m, m.obj.value) + step, true);
        settle();
      });
    }

    function applyLock() {
      root.classList.toggle('locked', !!o.locked);
      strips.forEach((e) => (e.fader || e.sw || e.choice)?.setAttribute('aria-disabled', String(!!o.locked)));
    }

    /* ── Big drag-scroller ──────────────────────────────────────────────── */
    function updateScroller() {
      if (destroyed) return;
      const axisY = rows;
      scroller.classList.toggle('is-vertical', axisY);
      root.classList.toggle('lcmx--rows', axisY);
      const client = axisY ? consoleEl.clientHeight : consoleEl.clientWidth;
      const total = axisY ? consoleEl.scrollHeight : consoleEl.scrollWidth;
      const overflow = total - client > 2;
      scroller.classList.toggle('hidden', !overflow);
      if (!overflow) return;
      const trackLen = axisY ? scroller.clientHeight : scroller.clientWidth;
      const size = Math.max(64, Math.round(trackLen * client / total));
      const pos = axisY ? consoleEl.scrollTop : consoleEl.scrollLeft;
      const offset = (trackLen - size) * (pos / Math.max(1, total - client));
      if (axisY) { thumb.style.height = size + 'px'; thumb.style.width = ''; thumb.style.transform = `translateY(${offset}px)`; }
      else { thumb.style.width = size + 'px'; thumb.style.height = ''; thumb.style.transform = `translateX(${offset}px)`; }
    }
    consoleEl.addEventListener('scroll', updateScroller, { passive: true });
    let sdrag = null;
    scroller.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const axisY = rows;
      const client = axisY ? consoleEl.clientHeight : consoleEl.clientWidth;
      const total = axisY ? consoleEl.scrollHeight : consoleEl.scrollWidth;
      const trackLen = axisY ? scroller.clientHeight : scroller.clientWidth;
      const size = axisY ? thumb.offsetHeight : thumb.offsetWidth;
      const ratio = (total - client) / Math.max(1, trackLen - size);
      if (!thumb.contains(e.target)) {
        // Tapping the track centres the thumb there, then keeps dragging.
        const rect = scroller.getBoundingClientRect();
        const at = (axisY ? e.clientY - rect.top : e.clientX - rect.left) - size / 2;
        const to = Math.max(0, at) * ratio;
        if (axisY) consoleEl.scrollTop = to; else consoleEl.scrollLeft = to;
      }
      sdrag = { id: e.pointerId, axisY, start: axisY ? e.clientY : e.clientX, from: axisY ? consoleEl.scrollTop : consoleEl.scrollLeft, ratio };
      scroller.setPointerCapture(e.pointerId);
      scroller.classList.add('is-dragging');
    });
    scroller.addEventListener('pointermove', (e) => {
      if (!sdrag || e.pointerId !== sdrag.id) return;
      const delta = (sdrag.axisY ? e.clientY : e.clientX) - sdrag.start;
      const to = sdrag.from + delta * sdrag.ratio;
      if (sdrag.axisY) consoleEl.scrollTop = to; else consoleEl.scrollLeft = to;
    });
    const sEnd = (e) => { if (sdrag && e.pointerId === sdrag.id) { sdrag = null; scroller.classList.remove('is-dragging'); } };
    scroller.addEventListener('pointerup', sEnd);
    scroller.addEventListener('pointercancel', sEnd);

    const ro = new ResizeObserver(() => {
      if (isRows() !== rows) render(); else updateScroller();
    });
    ro.observe(root);

    const inst = {
      async reload() {
        if (destroyed) return;
        try { await load(); render(); }
        catch (e) { strips.clear(); consoleEl.replaceChildren(); emptyEl.innerHTML = esc(e.message); emptyEl.classList.remove('hidden'); updateScroller(); }
      },
      render,
      paintMeters() {
        if (destroyed) return;
        strips.forEach((entry) => {
          if (!entry.meter) return;
          const v = meterLevels.get(entry.meterKey)?.shown || 0;
          if (Math.abs(v - entry.meterShown) < 0.002) return;
          entry.meterShown = v;
          // Clip instead of scale, so the green→red gradient stays put.
          const hide = `${((1 - v) * 100).toFixed(1)}%`;
          entry.meter.style.clipPath = rows ? `inset(0 ${hide} 0 0)` : `inset(${hide} 0 0 0)`;
        });
      },
      set(next) { Object.assign(o, next); render(); },
      setLocked(v) { o.locked = !!v; applyLock(); },
      isMoving(id, ri) { return strips.has(id) && (id.startsWith('param:') || ri === o.returnIndex) && (moving.get(id) || 0) > Date.now(); },
      refresh(id, ri) {
        const entry = strips.get(id);
        if (!entry) return;
        if (id.startsWith('send:') && ri !== o.returnIndex) return;
        if ((moving.get(id) || 0) > Date.now()) { if (entry.m.obj.display) entry.val.textContent = entry.m.obj.display; return; }
        paint(entry);
      },
      destroy() {
        destroyed = true; ro.disconnect(); instances.delete(inst); root.replaceChildren();
        if (!instances.size) meterDisconnect();
      },
    };
    instances.add(inst);
    meterConnect();
    return inst;
  }

  window.LCMixer = { load, dispatch, create, watchParam, setParam, findParam, get data() { return data; }, liveColor, esc };
})();
