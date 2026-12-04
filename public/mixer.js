/* mixer.js — /mixer: in-ear monitor mixing.
 *
 * Shows each track's send into ONE return track named with "+RETURN" (an
 * in-ear mix) at a time. The server only allows changing those sends, so the
 * FOH mix can't be affected from here. All guide tracks (+GUIDE, +LOOPGUIDE,
 * +JUMPGUIDE) arrive as one "Guide" strip. The chosen mix and the lock are
 * remembered per device ("my mix").
 *
 * Faders move relative to where you grab them (like a real console): a stray
 * tap never makes a level jump.
 */
(() => {
  'use strict';

  const store = {
    get(key, fallback) { try { const v = localStorage.getItem('lc-mixer-' + key); return v === null ? fallback : v; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem('lc-mixer-' + key, value); } catch {} },
  };
  try { document.documentElement.setAttribute('data-theme', localStorage.getItem('lc-theme') || 'midnight'); } catch {}

  const $ = (id) => document.getElementById(id);
  const page = $('mx-page'), consoleEl = $('mx-console'), head = $('mx-head'), tabs = $('mx-returns'), note = $('mx-note'), message = $('mx-message');
  const phone = matchMedia('(max-width: 640px)');

  let mixer = null;              // { returns, min, max, scale, tracks }
  let selected = Number(store.get('return', 'NaN'));
  let locked = store.get('locked', '0') === '1';
  let liveConnected = false;
  let loading = false;
  const moving = new Map();      // track key → time until which our own drag wins over echoes
  const strips = new Map();      // track key → { strip, fader, fill, thumb, val, track }

  const liveColor = (n) => Number.isFinite(n) ? '#' + (n & 0xffffff).toString(16).padStart(6, '0') : null;
  const range = () => Math.max(1e-9, mixer.max - mixer.min);
  const toFrac = (v) => Math.min(1, Math.max(0, (v - mixer.min) / range()));
  const toValue = (f) => mixer.min + Math.min(1, Math.max(0, f)) * range();
  const fallbackDisplay = (v) => `${Math.round(toFrac(v) * 100)}%`;
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function showToast(text) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    $('toast-container').appendChild(el);
    setTimeout(() => { el.classList.add('toast--out'); setTimeout(() => el.remove(), 200); }, 3000);
  }

  function showMessage(html) {
    message.innerHTML = html;
    message.classList.toggle('hidden', !html);
    if (html) { consoleEl.replaceChildren(); head.hidden = true; strips.clear(); }
  }

  /* ── Data ──────────────────────────────────────────────────────────────── */
  async function load() {
    if (loading) return;
    loading = true;
    try {
      const res = await fetch('/api/mixer');
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        mixer = null;
        showMessage(`<h2>Mixer unavailable</h2>${escapeHtml(data.error || 'Could not load the mixer.')}`);
        return;
      }
      mixer = data.mixer;
      render();
    } catch {
      showMessage('<h2>Mixer unavailable</h2>Could not reach LiveControl.');
    } finally {
      loading = false;
    }
  }

  /* ── Rendering ─────────────────────────────────────────────────────────── */
  function render() {
    strips.clear();
    if (!mixer.returns.length) {
      showMessage(`<h2>No in-ear returns found</h2>
        The mixer only controls sends to return tracks used for in-ear monitors, so the FOH mix is never touched.
        In Ableton, add <code>+RETURN</code> to the name of each in-ear return track — for example
        <code>Drums Return +RETURN</code> — then reload the setlist (Settings → Reload setlist from Live).`);
      return;
    }
    showMessage('');
    head.hidden = false;
    if (!mixer.returns.some((r) => r.index === selected)) selected = mixer.returns[0].index;

    tabs.replaceChildren(...mixer.returns.map((r) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'mx-tab';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(r.index === selected));
      const color = liveColor(r.color);
      if (color) tab.style.setProperty('--tc', color);
      tab.innerHTML = `<span class="mx-swatch"></span>${escapeHtml(r.name)}`;
      tab.addEventListener('click', () => { selected = r.index; store.set('return', String(r.index)); render(); });
      return tab;
    }));
    const current = mixer.returns.find((r) => r.index === selected);
    note.innerHTML = `Sending to <strong>${escapeHtml(current.name)}</strong> · in-ears only, FOH untouched`;

    const frag = document.createDocumentFragment();
    const scale = (mixer.scale || []).filter((t) => t.label);
    if (scale.length) {
      const gutter = document.createElement('div');
      gutter.className = 'mx-scale';
      gutter.setAttribute('aria-hidden', 'true');
      gutter.innerHTML = `<div class="mx-scale-track">${scale.map((t) =>
        `<span class="mx-scale-tick" style="bottom:${toFrac(t.value) * 100}%">${escapeHtml(t.label.replace(/\s*dB$/i, ''))}</span>`).join('')}</div>`;
      frag.appendChild(gutter);
    }
    const ticks = scale.map((t) => `<span style="bottom:${toFrac(t.value) * 100}%"></span>`).join('');

    for (const track of mixer.tracks) {
      const send = track.sends[selected];
      if (!send) continue;
      const strip = document.createElement('section');
      strip.className = `mx-strip${track.isGuide ? ' is-guide' : ''}${track.isGroup ? ' is-group' : ''}${track.inGroup ? ' in-group' : ''}`;
      const color = liveColor(track.color);
      if (color) strip.style.setProperty('--tc', color);
      const title = track.isGuide && track.members?.length ? `Guide: ${track.members.join(', ')}` : track.name;
      strip.title = title;
      strip.innerHTML = `
        <div class="mx-strip-head">
          <span class="mx-cap"></span>
          <div class="mx-name">${track.isGuide ? '<i class="fa-solid fa-headset" aria-hidden="true"></i>' : ''}${escapeHtml(track.name)}</div>
          ${track.isGuide && track.members?.length > 1 ? `<span class="mx-tag">${track.members.length} tracks</span>` : track.isGroup ? '<span class="mx-tag">Group</span>' : ''}
        </div>
        <div class="mx-fader" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="100" aria-label="${escapeHtml(title)} send to ${escapeHtml(current.name)}">
          <div class="mx-fader-ticks">${ticks}</div>
          <div class="mx-fader-track"><div class="mx-fader-fill"></div></div>
          <div class="mx-thumb"></div>
        </div>
        <div class="mx-strip-foot"><span class="mx-val"></span></div>`;
      frag.appendChild(strip);
      const entry = {
        strip, track,
        fader: strip.querySelector('.mx-fader'), fill: strip.querySelector('.mx-fader-fill'),
        thumb: strip.querySelector('.mx-thumb'), val: strip.querySelector('.mx-val'),
      };
      strips.set(track.key, entry);
      setStrip(track.key, send.value, send.display);
      bindFader(entry);
    }
    consoleEl.replaceChildren(frag);
    applyLock();
  }

  function paint(entry, frac) {
    const pct = `${frac * 100}%`;
    if (phone.matches) {
      entry.fill.style.height = ''; entry.fill.style.width = pct;
      entry.thumb.style.bottom = ''; entry.thumb.style.left = pct;
    } else {
      entry.fill.style.width = ''; entry.fill.style.height = pct;
      entry.thumb.style.left = ''; entry.thumb.style.bottom = pct;
    }
    entry.fader.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
  }

  function setStrip(key, value, display) {
    const entry = strips.get(key);
    if (!entry) return;
    paint(entry, toFrac(value));
    entry.val.textContent = display || fallbackDisplay(value);
    entry.fader.setAttribute('aria-valuetext', entry.val.textContent);
  }

  /* ── Fader input → server (throttled while dragging) ───────────────────── */
  function bindFader(entry) {
    const { fader, track } = entry;
    let timer = null, pending = null;
    const flush = () => {
      clearTimeout(timer);
      timer = null;
      if (pending == null) return;
      const value = pending;
      pending = null;
      fetch('/api/mixer/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ track: track.key, returnIndex: selected, value }),
      }).then((res) => res.json()).then((data) => { if (!data.ok) showToast(data.error || 'Could not change the send'); })
        .catch(() => showToast('Could not reach LiveControl'));
    };
    const setFrac = (frac, now = false) => {
      frac = Math.min(1, Math.max(0, frac));
      const value = toValue(frac);
      moving.set(track.key, Date.now() + 700);
      entry.strip.classList.add('is-moving');
      paint(entry, frac);
      const cached = track.sends[selected];
      if (cached) cached.value = value;
      pending = value;
      if (now) flush();
      else if (!timer) timer = setTimeout(flush, 50);
    };
    const settle = () => {
      flush();
      moving.set(track.key, Date.now() + 700);
      setTimeout(() => { if ((moving.get(track.key) || 0) <= Date.now()) entry.strip.classList.remove('is-moving'); }, 750);
    };

    // Relative drag: the level follows the finger from where it was grabbed.
    let drag = null;
    fader.addEventListener('pointerdown', (e) => {
      if (locked || (e.pointerType === 'mouse' && e.button !== 0)) return;
      e.preventDefault();
      fader.focus({ preventScroll: true });
      const rect = fader.getBoundingClientRect();
      drag = {
        id: e.pointerId, horizontal: phone.matches,
        start: phone.matches ? e.clientX : e.clientY,
        length: phone.matches ? rect.width : rect.height,
        frac: toFrac(track.sends[selected]?.value ?? 0),
        fine: e.shiftKey,
      };
      fader.setPointerCapture(e.pointerId);
    });
    fader.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const delta = drag.horizontal ? e.clientX - drag.start : drag.start - e.clientY;
      setFrac(drag.frac + (delta / Math.max(40, drag.length)) * (e.shiftKey ? 0.25 : 1));
    });
    const end = (e) => { if (drag && e.pointerId === drag.id) { drag = null; settle(); } };
    fader.addEventListener('pointerup', end);
    fader.addEventListener('pointercancel', end);

    fader.addEventListener('keydown', (e) => {
      if (locked) return;
      const step = { ArrowUp: 0.02, ArrowRight: 0.02, ArrowDown: -0.02, ArrowLeft: -0.02, PageUp: 0.1, PageDown: -0.1 }[e.key];
      if (step == null) return;
      e.preventDefault();
      setFrac(toFrac(track.sends[selected]?.value ?? 0) + step, true);
      settle();
    });
  }

  function applyLock() {
    page.classList.toggle('locked', locked);
    const btn = $('mx-lock');
    btn.setAttribute('aria-pressed', String(locked));
    btn.querySelector('i').className = `fa-solid ${locked ? 'fa-lock' : 'fa-lock-open'} mb-icon`;
    btn.querySelector('.mb-label').textContent = locked ? 'Locked' : 'Lock';
    strips.forEach(({ fader }) => fader.setAttribute('aria-disabled', String(locked)));
  }
  $('mx-lock').addEventListener('click', () => { locked = !locked; store.set('locked', locked ? '1' : '0'); applyLock(); });

  // Switching between phone and console layout repaints the faders.
  phone.addEventListener('change', () => {
    strips.forEach((entry, key) => { const s = entry.track.sends[selected]; if (s) setStrip(key, s.value, s.display); });
  });

  /* ── Live updates ──────────────────────────────────────────────────────── */
  function onMixerEvent(event) {
    if (!event) return;
    if (event.type === 'reset') { mixer = null; if (liveConnected) load(); return; }
    if (event.type !== 'send' || !mixer) return;
    const track = mixer.tracks.find((t) => t.key === event.key);
    const send = track?.sends[event.returnIndex];
    if (!send) return;
    const mine = (moving.get(event.key) || 0) > Date.now() && event.returnIndex === selected;
    if (!mine) send.value = event.value;
    if (event.display) send.display = event.display;
    if (event.returnIndex !== selected) return;
    // While this device is moving a fader, don't let echoes pull it back.
    if (mine) {
      const entry = strips.get(event.key);
      if (entry && event.display) entry.val.textContent = event.display;
      return;
    }
    setStrip(event.key, send.value, send.display);
  }

  let delay = 1000;
  function connect() {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
    ws.onopen = () => { delay = 1000; };
    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch { return; }
      if (msg.type === 'state') {
        const was = liveConnected;
        liveConnected = !!msg.payload.connected;
        $('mx-conn').className = `conn-dot ${liveConnected ? 'connected' : 'disconnected'}`;
        if (liveConnected && !was) load();
        if (!liveConnected) { mixer = null; showMessage('<h2>Waiting for Ableton Live…</h2>The mixer appears once Live is connected.'); }
      } else if (msg.type === 'mixer') {
        onMixerEvent(msg.payload);
      }
    };
    ws.onclose = () => {
      $('mx-conn').className = 'conn-dot disconnected';
      setTimeout(connect, delay);
      delay = Math.min(delay * 2, 10000);
    };
    ws.onerror = () => ws.close();
  }

  applyLock();
  connect();
})();
