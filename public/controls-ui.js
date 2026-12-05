/* controls-ui.js — plugin controls (devices named "+CONTROL" in Live).
 *
 *   LCControls.deviceCard(control, opts)      → { el, destroy }  a device card
 *   LCControls.paramControl(control, p, opts) → { el, destroy }  one control
 *   LCControls.renderGroups(container, controls, opts) → destroy()  cards grouped by track
 *   LCControls.openChannel(trackKey, opts)    → a track's channel view (send fader + its plugins)
 *
 * Continuous parameters are knobs (drag up/down, Shift = fine, arrow keys,
 * mouse wheel), two-state ones are switches ("On" becomes the card's power
 * button), multi-choice ones are segmented buttons or a menu. Everything
 * stays in sync with Live and other devices through LCMixer.
 * opts.locked: () => bool — when true nothing can be changed.
 */
(() => {
  'use strict';
  const M = window.LCMixer;
  const esc = M.esc;
  const clamp01 = (f) => Math.min(1, Math.max(0, f));
  const isOnParam = (p) => p.name === 'On';
  const kindOf = (p) => !p.quantized ? 'knob' : (p.items?.length === 2 || (p.min === 0 && p.max === 1)) ? 'toggle' : 'choice';
  const frac = (p, v = p.value) => clamp01((v - p.min) / Math.max(1e-9, p.max - p.min));
  const label = (p) => p.display || (p.quantized ? (p.items?.[Math.round(p.value)] ?? String(Math.round(p.value))) : `${Math.round(frac(p) * 100)}%`);
  const notLocked = (opts) => !(opts.locked && opts.locked());

  // 270° arc on a circle of r=40 (circumference ≈ 251.33).
  const C = 2 * Math.PI * 40, ARC = C * 0.75;

  function knob(control, p, opts) {
    const el = document.createElement('div');
    el.className = 'lcc-knob';
    const bipolar = p.min < 0 && p.max > 0;
    el.innerHTML = `
      <div class="lcc-dial" role="slider" tabindex="0" aria-label="${esc(control.device)} ${esc(p.name)}" aria-valuemin="0" aria-valuemax="100">
        <svg viewBox="0 0 100 100" aria-hidden="true">
          <circle class="lcc-arc-bg" cx="50" cy="50" r="40" stroke-dasharray="${ARC} ${C}" transform="rotate(135 50 50)"/>
          <circle class="lcc-arc" cx="50" cy="50" r="40" transform="rotate(135 50 50)"/>
          <circle class="lcc-knob-cap" cx="50" cy="50" r="29"/>
          <line class="lcc-pointer" x1="50" y1="23" x2="50" y2="31"/>
        </svg>
        <div class="lcc-val"></div>
      </div>
      <div class="lcc-name">${esc(p.name)}</div>`;
    const dial = el.querySelector('.lcc-dial'), arc = el.querySelector('.lcc-arc'), ptr = el.querySelector('.lcc-pointer'), val = el.querySelector('.lcc-val');
    const zero = bipolar ? frac(p, 0) : 0;
    const paint = () => {
      const f = frac(p);
      const from = Math.min(zero, f), to = Math.max(zero, f);
      arc.setAttribute('stroke-dasharray', `${ARC * (to - from)} ${C}`);
      arc.setAttribute('stroke-dashoffset', String(-ARC * from));
      ptr.setAttribute('transform', `rotate(${-135 + 270 * f} 50 50)`);
      val.textContent = label(p);
      dial.setAttribute('aria-valuenow', String(Math.round(f * 100)));
      dial.setAttribute('aria-valuetext', val.textContent);
    };
    const setF = (f, now = false) => M.setParam(p.key, p.min + clamp01(f) * (p.max - p.min), { now });
    let drag = null;
    dial.addEventListener('pointerdown', (e) => {
      if (!notLocked(opts) || (e.pointerType === 'mouse' && e.button !== 0)) return;
      e.preventDefault(); e.stopPropagation();
      dial.focus({ preventScroll: true });
      drag = { id: e.pointerId, y: e.clientY, x: e.clientX, f: frac(p) };
      dial.setPointerCapture(e.pointerId);
      el.classList.add('is-active');
    });
    dial.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      // Up or right turns it up; 220 px is the full range.
      const delta = (drag.y - e.clientY) + (e.clientX - drag.x) * 0.5;
      setF(drag.f + (delta / 220) * (e.shiftKey ? 0.25 : 1));
    });
    const end = (e) => { if (drag && e.pointerId === drag.id) { drag = null; el.classList.remove('is-active'); M.setParam(p.key, p.value, { now: true }); } };
    dial.addEventListener('pointerup', end);
    dial.addEventListener('pointercancel', end);
    dial.addEventListener('keydown', (e) => {
      if (!notLocked(opts)) return;
      const step = { ArrowUp: 0.02, ArrowRight: 0.02, ArrowDown: -0.02, ArrowLeft: -0.02, PageUp: 0.1, PageDown: -0.1 }[e.key];
      if (step == null) return;
      e.preventDefault();
      setF(frac(p) + step * (e.shiftKey ? 0.25 : 1), true);
    });
    dial.addEventListener('wheel', (e) => {
      if (!notLocked(opts) || !opts.wheel) return;
      e.preventDefault();
      setF(frac(p) - Math.sign(e.deltaY) * 0.01, true);
    }, { passive: false });
    paint();
    return { el, paint };
  }

  function toggle(control, p, opts) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'lcc-toggle';
    el.setAttribute('aria-label', `${control.device} ${p.name}`);
    el.innerHTML = `<span class="lcc-led"></span><span class="lcc-toggle-name">${esc(p.name)}</span><span class="lcc-toggle-state"></span>`;
    const state = el.querySelector('.lcc-toggle-state');
    const isOn = () => p.value >= (p.min + p.max) / 2;
    const paint = () => { el.setAttribute('aria-pressed', String(isOn())); state.textContent = label(p); };
    el.addEventListener('click', () => { if (notLocked(opts)) M.setParam(p.key, isOn() ? p.min : p.max, { now: true }); });
    paint();
    return { el, paint };
  }

  function choice(control, p, opts) {
    const items = p.items?.length ? p.items : Array.from({ length: p.max - p.min + 1 }, (_, i) => String(p.min + i));
    const el = document.createElement('div');
    el.className = 'lcc-choice';
    const short = items.length <= 4 && items.join('').length <= 26;
    if (short) {
      el.innerHTML = `<div class="lcc-choice-name">${esc(p.name)}</div><div class="lcc-seg" role="radiogroup" aria-label="${esc(p.name)}">${
        items.map((it, i) => `<button type="button" role="radio" data-i="${i}">${esc(it)}</button>`).join('')}</div>`;
      el.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
        if (notLocked(opts)) M.setParam(p.key, p.min + Number(b.dataset.i), { now: true });
      }));
    } else {
      el.innerHTML = `<label class="lcc-choice-name">${esc(p.name)}<select class="lcc-select">${
        items.map((it, i) => `<option value="${i}">${esc(it)}</option>`).join('')}</select></label>`;
      const sel = el.querySelector('select');
      sel.addEventListener('change', () => { if (notLocked(opts)) M.setParam(p.key, p.min + Number(sel.value), { now: true }); else paint(); });
    }
    const paint = () => {
      const i = Math.round(p.value) - p.min;
      if (short) el.querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(Number(b.dataset.i) === i)));
      else el.querySelector('select').value = String(i);
    };
    paint();
    return { el, paint };
  }

  function paramControl(control, p, opts = {}) {
    const kind = kindOf(p);
    const ctl = kind === 'knob' ? knob(control, p, opts) : kind === 'toggle' ? toggle(control, p, opts) : choice(control, p, opts);
    const unwatch = M.watchParam(p.key, () => ctl.paint());
    return { el: ctl.el, kind, destroy: unwatch };
  }

  /** A device card. opts.params: param names to show (null = all). */
  function deviceCard(control, opts = {}) {
    const color = M.liveColor(control.color);
    const card = document.createElement('section');
    card.className = 'lcc-card';
    if (color) card.style.setProperty('--tc', color);
    const wanted = opts.params?.length ? opts.params : null;
    const params = (wanted ? wanted.map((n) => control.params.find((p) => p.name === n)).filter(Boolean) : control.params);
    const power = control.params.find(isOnParam);
    const showPower = power && (!wanted || wanted.includes('On'));
    card.innerHTML = `
      <header class="lcc-head">
        <span class="lcc-cap"></span>
        <div class="lcc-titles"><div class="lcc-device">${esc(control.device)}</div>${opts.hideTrack ? '' : `<div class="lcc-track">${esc(control.track)}</div>`}</div>
        ${showPower ? '<button type="button" class="lcc-power" title="Device on/off"><i class="fa-solid fa-power-off" aria-hidden="true"></i></button>' : ''}
      </header>
      <div class="lcc-knobs"></div><div class="lcc-choices"></div><div class="lcc-toggles"></div>`;
    const parts = [];
    for (const p of params) {
      if (isOnParam(p)) continue;
      const c = paramControl(control, p, opts);
      parts.push(c);
      card.querySelector(c.kind === 'knob' ? '.lcc-knobs' : c.kind === 'choice' ? '.lcc-choices' : '.lcc-toggles').appendChild(c.el);
    }
    card.querySelectorAll('.lcc-knobs, .lcc-choices, .lcc-toggles').forEach((s) => { if (!s.children.length) s.remove(); });
    let unPower = () => {};
    if (showPower) {
      const btn = card.querySelector('.lcc-power');
      const paint = () => {
        const on = power.value >= (power.min + power.max) / 2;
        btn.setAttribute('aria-pressed', String(on));
        card.classList.toggle('is-bypassed', !on);
      };
      btn.addEventListener('click', () => {
        if (notLocked(opts)) M.setParam(power.key, power.value >= (power.min + power.max) / 2 ? power.min : power.max, { now: true });
      });
      unPower = M.watchParam(power.key, paint);
      paint();
    }
    return { el: card, destroy() { parts.forEach((c) => c.destroy()); unPower(); } };
  }

  /** Cards grouped under their track. Returns destroy(). */
  function renderGroups(container, controls, opts = {}) {
    const groups = new Map();
    for (const c of controls) {
      const k = c.trackKey || c.track;
      if (!groups.has(k)) groups.set(k, { name: c.track, color: c.color, trackKey: c.trackKey, list: [] });
      groups.get(k).list.push(c);
    }
    const cards = [];
    const frag = document.createDocumentFragment();
    for (const g of groups.values()) {
      const sec = document.createElement('div');
      sec.className = 'lcc-group';
      const color = M.liveColor(g.color);
      if (color) sec.style.setProperty('--tc', color);
      sec.innerHTML = `<div class="lcc-group-head"><span class="lcc-group-dot"></span><span class="lcc-group-name">${esc(g.name)}</span><span class="lcc-group-count">${g.list.length} device${g.list.length > 1 ? 's' : ''}</span></div><div class="lcc-group-cards"></div>`;
      const box = sec.querySelector('.lcc-group-cards');
      for (const c of g.list) { const card = deviceCard(c, { ...opts, hideTrack: true }); cards.push(card); box.appendChild(card.el); }
      frag.appendChild(sec);
    }
    container.replaceChildren(frag);
    return () => cards.forEach((c) => c.destroy());
  }

  /* ── Channel view: one track's send fader + its plugins ─────────────── */
  let openSheet = null;
  function openChannel(trackKey, opts = {}) {
    openSheet?.close();
    const data = M.data;
    if (!data) return;
    const track = data.tracks.find((t) => t.key === trackKey);
    const controls = data.controls.filter((c) => c.trackKey === trackKey);
    const ret = data.returns.find((r) => r.index === opts.returnIndex);
    const color = M.liveColor(track?.color ?? controls[0]?.color);
    const wrap = document.createElement('div');
    wrap.className = 'lcc-sheet-wrap';
    wrap.innerHTML = `
      <div class="lcc-sheet-backdrop"></div>
      <div class="lcc-sheet" role="dialog" aria-modal="true" aria-label="${esc(track?.name || 'Track')}">
        <header class="lcc-sheet-head">
          <span class="lcc-sheet-cap"></span>
          <div class="lcc-sheet-titles">
            <div class="lcc-sheet-name">${esc(track?.name || controls[0]?.track || 'Track')}</div>
            <div class="lcc-sheet-sub">${ret ? `Send to ${esc(ret.name)} · in-ears only` : 'Plugin controls'}${controls.length ? ` · ${controls.length} plugin${controls.length > 1 ? 's' : ''}` : ''}</div>
          </div>
          <button type="button" class="lcc-sheet-close" aria-label="Close"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
        </header>
        <div class="lcc-sheet-body">
          ${track && ret ? '<div class="lcc-sheet-fader"></div>' : ''}
          <div class="lcc-sheet-fx"></div>
        </div>
      </div>`;
    if (color) wrap.style.setProperty('--tc', color);
    document.body.appendChild(wrap);
    let fader = null;
    if (track && ret) {
      fader = M.create(wrap.querySelector('.lcc-sheet-fader'), {
        returnIndex: ret.index, items: [`send:${trackKey}`], layout: matchMedia('(max-width: 640px)').matches ? 'rows' : 'console', locked: opts.locked?.() ?? false,
      });
      fader.render();
    }
    const fx = wrap.querySelector('.lcc-sheet-fx');
    const destroyCards = [];
    if (controls.length) {
      for (const c of controls) { const card = deviceCard(c, { ...opts, hideTrack: true, wheel: true }); destroyCards.push(card); fx.appendChild(card.el); }
    } else {
      fx.innerHTML = `<div class="lcc-empty"><i class="fa-solid fa-plug" aria-hidden="true"></i>
        <p>No plugin controls on this track.</p>
        <p class="lcc-hint">In Live, rename a device on it to include <code>+CONTROL</code> — e.g. <code>Utility +CONTROL[Gain, Mute]</code> — then reload.</p></div>`;
    }
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    function close() {
      fader?.destroy();
      destroyCards.forEach((c) => c.destroy());
      document.removeEventListener('keydown', onKey);
      wrap.classList.add('is-closing');
      setTimeout(() => wrap.remove(), 160);
      if (openSheet?.close === close) openSheet = null;
    }
    wrap.querySelector('.lcc-sheet-backdrop').addEventListener('click', close);
    wrap.querySelector('.lcc-sheet-close').addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    requestAnimationFrame(() => wrap.classList.add('is-open'));
    openSheet = { close };
    return openSheet;
  }

  window.LCControls = { deviceCard, paramControl, renderGroups, openChannel, kindOf };
})();
