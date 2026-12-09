/* mixer.js — /mixer: in-ear monitor mixing + performer controls.
 *
 * Tabs: one per return track named with "+RETURN" (an in-ear mix) showing
 * each track's send into it, plus "Controls" for devices named with
 * "+CONTROL" in Live (e.g. a Utility on the click). The server refuses
 * anything else, so the FOH mix can't be affected from here. The chosen tab
 * and the lock are remembered per device. Faders, switches and the big
 * scroller come from mixer-core.js (shared with canvas Mixer widgets).
 */
(() => {
  'use strict';

  const store = {
    get(key, fallback) { try { const v = localStorage.getItem('lc-mixer-' + key); return v === null ? fallback : v; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem('lc-mixer-' + key, value); } catch {} },
  };
  try { document.documentElement.setAttribute('data-theme', localStorage.getItem('lc-theme') || 'stage'); } catch {}

  const $ = (id) => document.getElementById(id);
  const { esc, liveColor } = window.LCMixer;
  const head = $('mx-head'), tabs = $('mx-returns'), note = $('mx-note'), message = $('mx-message');
  const phone = matchMedia('(max-width: 640px)');

  const params = new URLSearchParams(location.search);
  let selected = store.get('return', '');   // a return index as text, or "controls"
  // Links: /mixer?tab=plugins, /mixer?mix=<return name>, /mixer?track=<track name> (opens its channel view)
  let wantTab = params.get('tab'), wantMix = params.get('mix'), wantTrack = params.get('track');
  let locked = store.get('locked', '0') === '1';
  let liveConnected = false;

  let currentReturn = null;
  const mixerUI = window.LCMixer.create($('mx-console'), {
    isRows: () => phone.matches, locked,
    // Tap a track name → that track's send + its plugins.
    onOpen: (key) => window.LCControls.openChannel(key, { returnIndex: currentReturn, locked: () => locked }),
  });
  const devices = $('mx-devices');
  let destroyDevices = () => {};
  function showDevices(show) {
    devices.classList.toggle('hidden', !show);
    $('mx-console').classList.toggle('hidden', show);
  }
  phone.addEventListener('change', () => mixerUI.render());

  function showMessage(html) {
    message.innerHTML = html;
    message.classList.toggle('hidden', !html);
    $('mx-console').classList.toggle('hidden', !!html);
    if (html) { head.hidden = true; devices.classList.add('hidden'); }
  }

  async function load(force = false) {
    let mixer;
    try { mixer = await window.LCMixer.load(force); }
    catch (e) { showMessage(`<h2>Mixer unavailable</h2>${esc(e.message)}`); return; }
    render(mixer);
  }

  function render(mixer) {
    const hasControls = mixer.controls.length > 0;
    if (!mixer.returns.length && !hasControls) {
      showMessage(`<h2>Nothing to mix yet</h2>
        The mixer only controls sends to in-ear return tracks, so the FOH mix is never touched.
        In Ableton, add <code>+RETURN</code> to each in-ear return track's name — e.g. <code>Drums Return +RETURN</code>.<br><br>
        For performer controls (like a Utility on the click), add <code>+CONTROL</code> to a device's name —
        e.g. <code>Click Gain +CONTROL[Gain, Mute]</code>. Then reload the setlist (Settings → Reload setlist from Live).`);
      return;
    }
    showMessage('');
    head.hidden = false;
    if (wantTab === 'plugins' && hasControls) selected = 'controls';
    const mixMatch = wantMix && mixer.returns.find((r) => r.name.toLowerCase() === wantMix.toLowerCase());
    if (mixMatch) selected = String(mixMatch.index);
    wantTab = wantMix = null;
    const valid = (s) => (s === 'controls' && hasControls) || mixer.returns.some((r) => String(r.index) === s);
    if (!valid(selected)) selected = mixer.returns[0] ? String(mixer.returns[0].index) : 'controls';

    const tabList = mixer.returns.map((r) => ({ id: String(r.index), name: r.name, color: liveColor(r.color), icon: 'fa-headphones' }));
    if (hasControls) tabList.push({ id: 'controls', name: 'Controls', color: null, icon: 'fa-sliders' });
    tabs.replaceChildren(...tabList.map((t) => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = `mx-tab${t.id === 'controls' ? ' mx-tab--controls' : ''}`;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(t.id === selected));
      if (t.color) tab.style.setProperty('--tc', t.color);
      tab.innerHTML = t.id === 'controls'
        ? `<i class="fa-solid ${t.icon}" aria-hidden="true"></i>${esc(t.name)}`
        : `<span class="mx-swatch"></span>${esc(t.name)}`;
      tab.addEventListener('click', () => { selected = t.id; store.set('return', t.id); render(mixer); });
      if (t.id === 'controls') tab.innerHTML = `<i class="fa-solid fa-plug" aria-hidden="true"></i>Plugins`;
      return tab;
    }));

    if (selected === 'controls') {
      note.innerHTML = 'Plugin controls · devices named <strong>+CONTROL</strong> in Live';
      if (currentReturn == null) currentReturn = mixer.returns[0]?.index ?? null;
      destroyDevices();
      destroyDevices = window.LCControls.renderGroups(devices, mixer.controls, { locked: () => locked, wheel: true });
      showDevices(true);
    } else {
      const current = mixer.returns.find((r) => String(r.index) === selected);
      currentReturn = current.index;
      note.innerHTML = `Sending to <strong>${esc(current.name)}</strong> · tap a track name for its plugins`;
      showDevices(false);
      mixerUI.set({ view: 'sends', returnIndex: current.index, empty: 'No tracks send to this return' });
    }
    if (wantTrack) {
      const name = wantTrack.toLowerCase();
      wantTrack = null;
      const t = mixer.tracks.find((x) => x.name.toLowerCase() === name);
      const c = mixer.controls.find((x) => x.track.toLowerCase() === name);
      const key = t?.key || c?.trackKey;
      if (key) window.LCControls.openChannel(key, { returnIndex: currentReturn, locked: () => locked });
    }
  }

  function applyLock() {
    document.getElementById('mx-page').classList.toggle('locked', locked);
    devices.classList.toggle('locked', locked);
    mixerUI.setLocked(locked);
    const btn = $('mx-lock');
    btn.setAttribute('aria-pressed', String(locked));
    btn.querySelector('i').className = `fa-solid ${locked ? 'fa-lock' : 'fa-lock-open'} mb-icon`;
    btn.querySelector('.mb-label').textContent = locked ? 'Locked' : 'Lock';
  }
  $('mx-lock').addEventListener('click', () => { locked = !locked; store.set('locked', locked ? '1' : '0'); applyLock(); });

  /* ── Live updates ──────────────────────────────────────────────────────── */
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
        window.LCNav?.setConnected(liveConnected);
        // Fresh values after Live (or this socket) comes back: changes made
        // while we were away were never received.
        if (liveConnected && !was) load(true);
        if (!liveConnected) showMessage('<h2>Waiting for Ableton Live…</h2>The mixer appears once Live is connected.');
      } else if (msg.type === 'mixer') {
        window.LCMixer.dispatch(msg.payload);
        if (msg.payload?.type === 'reset' && liveConnected) load();
      }
    };
    ws.onclose = () => {
      liveConnected = false; // so the reconnect reloads the mixer
      window.LCNav?.setConnected(false);
      setTimeout(connect, delay);
      delay = Math.min(delay * 2, 10000);
    };
    ws.onerror = () => ws.close();
  }

  applyLock();
  connect();
})();
