/* comms.js — the "Comms" panel and corner notifications, shared by every page
 * (main view, Canvas, Lyrics). Talks to the server over its own /comms socket.
 *
 * Public API (window.LCComms): open(view?), presets, sendPreset(key),
 * send(text, opts), onChange(fn), messages(), me().
 */
(() => {
  'use strict';

  /* ── Preset catalogue ──────────────────────────────────────────────────── */
  // Each category is a sub-menu. `urgent` items need a press-and-hold to send
  // and stay on every screen until someone answers.
  const CATEGORIES = [
    { id: 'mix', label: 'My Mix', color: 'blue', hint: 'More / less of a track in someone’s ears', flow: 'mix' },
    { id: 'monitors', label: 'Monitors', color: 'orange', items: [
      { text: 'Monitors dead', urgent: true }, 'In-ears dead', 'In-ears cutting out', 'Wedge not working',
      'Feedback!', 'No click', 'Click too loud', 'Can’t hear myself', 'Mix too loud', 'Mix too quiet'] },
    { id: 'drums', label: 'Drums', color: 'purple', items: [
      'Drum issue', 'Kick mic', 'Snare mic', 'Need sticks', 'Broken head', 'Pedal broken',
      'Hi-hat / clutch', 'Cymbal stand falling', 'Kit moving', 'Throne'] },
    { id: 'guitar', label: 'Guitar', color: 'teal', items: [
      'Guitar issue', 'Broken string', 'No signal', 'Amp dead', 'Pedalboard issue', 'Out of tune',
      'Need spare guitar', 'Wireless dropping', 'Cable / strap'] },
    { id: 'bass', label: 'Bass', color: 'green', items: [
      'Bass issue', 'Broken string', 'No signal', 'Amp / DI dead', 'Out of tune', 'Need spare bass',
      'Wireless dropping', 'Cable / strap'] },
    { id: 'mic', label: 'Microphone', color: 'pink', items: [
      'Microphone issue', 'Mic dead', 'Mic cutting out', 'Mic too quiet', 'Mic stand problem',
      'Need spare mic', 'Mic battery low'] },
    { id: 'signal', label: 'Signal', color: 'yellow', items: [
      'Signal dropping', 'In-ears dropping', 'Wireless mic dropping', 'Guitar wireless dropping',
      'Tracks / playback dropping', 'Click dropping', 'LiveControl lagging'] },
    { id: 'security', label: 'Security', color: 'red', items: [
      { text: 'Security issue', urgent: true }, { text: 'Person on stage', urgent: true },
      { text: 'Crowd crush', urgent: true }, { text: 'Fight in crowd', urgent: true },
      { text: 'Medical: need a medic', urgent: true }, 'Barrier problem'] },
    { id: 'general', label: 'General', color: 'grey', items: [
      'Ready', 'Stand by', 'Hold on', 'All good, thanks', 'Need a tech on stage', 'Need water',
      'Need a towel', 'Running long', 'Wrap it up'] },
  ];
  const SHOW_STOP = { key: 'show-stop', category: 'stop', group: 'Emergency', label: 'Show stop', text: 'SHOW STOP', urgent: true };

  // Flat preset list: { key, category, label, text, urgent }.
  const PRESETS = [SHOW_STOP, ...CATEGORIES.flatMap((cat) => (cat.items || []).map((item) => {
    const it = typeof item === 'string' ? { text: item } : item;
    const generic = it.text.toLowerCase().startsWith(cat.label.toLowerCase().replace(/s$/, ''));
    return {
      key: `${cat.id}:${it.text}`, category: cat.id, group: cat.label, label: it.text, urgent: !!it.urgent,
      // "Guitar: Broken string" — but "Guitar issue" / "Security issue" stand alone.
      text: generic || cat.id === 'general' || cat.id === 'security' ? it.text : `${cat.label}: ${it.text}`,
    };
  }))];
  const CATEGORY_COLOR = Object.fromEntries([['stop', 'red'], ['text', 'grey'], ...CATEGORIES.map((c) => [c.id, c.color])]);
  const categoryLabel = (id) => id === 'stop' ? 'Show stop' : id === 'text' ? 'Message' : (CATEGORIES.find((c) => c.id === id)?.label || 'Comms');

  const ROLES = ['Vocals', 'Guitar', 'Bass', 'Drums', 'Keys', 'FOH', 'Monitors', 'Stage manager', 'Tech', 'Playback'];
  const MIX_COMMON = ['Me', 'Vocals', 'Backing vocals', 'Guitar', 'Bass', 'Kick', 'Snare', 'Drums', 'Keys', 'Click', 'Tracks', 'Talkback', 'Everything'];
  const MIX_WHO = ['Vocals', 'Guitar', 'Bass', 'Drums', 'Keys', 'Everyone’s'];
  const NOTIFY_MAX_AGE = 10 * 60 * 1000;
  let clockSkew = 0;                       // server clock − this device's clock
  const now = () => Date.now() + clockSkew;
  const NORMAL_HIDE_MS = 25000;

  /* ── Device settings ───────────────────────────────────────────────────── */
  const store = {
    get(key, fallback) { try { const v = localStorage.getItem('lc-comms-' + key); return v === null ? fallback : v; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem('lc-comms-' + key, value); } catch {} },
  };
  const me = { id: store.get('id', ''), name: store.get('name', '') };
  if (!me.id) { me.id = (crypto.randomUUID?.() || String(Math.random()).slice(2)); store.set('id', me.id); }
  const settings = {
    notify: store.get('notify', '1') === '1',
    seeAll: store.get('seeAll', '0') === '1',
    sound: store.get('sound', '0') === '1',
    to: store.get('to', ''),
  };
  let seen = new Set();
  try { seen = new Set(JSON.parse(store.get('seen', '[]'))); } catch {}
  function markSeen(id) {
    seen.add(id);
    store.set('seen', JSON.stringify([...seen].slice(-300)));
  }

  /* ── State ─────────────────────────────────────────────────────────────── */
  let messages = [];
  let roster = [];
  let sessionTracks = null;
  let unread = 0;
  const listeners = new Set();
  const emit = () => listeners.forEach((fn) => { try { fn(messages); } catch (e) { console.error(e); } });

  const same = (a, b) => !!a && !!b && a.localeCompare(b, undefined, { sensitivity: 'accent' }) === 0;
  const isMine = (m) => m.fromId === me.id;
  const forMe = (m) => !m.to || settings.seeAll || isMine(m) || same(m.to, me.name);
  const ackedByMe = (m) => m.acks.some((a) => a.clientId === me.id);

  /* ── DOM helpers ───────────────────────────────────────────────────────── */
  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  function btn(cls, text, onClick) {
    const b = h('button', cls, text);
    b.type = 'button';
    if (onClick) b.addEventListener('click', onClick);
    return b;
  }
  function ago(ts) {
    const s = Math.max(0, Math.round((now() - ts) / 1000));
    if (s < 10) return 'now';
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  const route = (m) => `${m.from} → ${m.to || 'Everyone'}`;

  /* ── Network ───────────────────────────────────────────────────────────── */
  let ws = null;
  let delay = 1000;
  let online = false;
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/comms`);
    ws.onopen = () => { delay = 1000; online = true; hello(); refresh(); };
    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch { return; }
      if (msg.type === 'comms-init') {
        // This device's clock vs the server's (message times are server times).
        if (Number.isFinite(msg.payload.serverTime)) clockSkew = msg.payload.serverTime - Date.now();
        messages = msg.payload.messages || [];
        // Messages cleared while this device was offline: drop their cards.
        const live = new Set(messages.map((m) => m.id));
        [...cards.keys()].forEach((id) => { if (!live.has(id)) removeCard(id); });
        roster = msg.payload.roster || [];
        messages.forEach((m) => maybeNotify(m));
        recountUnread();
      } else if (msg.type === 'comms-message') {
        messages.push(msg.payload);
        if (messages.length > 200) messages.shift();
        maybeNotify(msg.payload);
        recountUnread();
      } else if (msg.type === 'comms-ack') {
        const m = messages.find((x) => x.id === msg.payload.id);
        if (m) {
          const before = m.acks.length;
          m.acks = msg.payload.acks;
          onAcked(m, m.acks.slice(before));
        }
      } else if (msg.type === 'comms-roster') {
        roster = msg.payload || [];
      } else if (msg.type === 'comms-clear') {
        messages = [];
        clearStack();
        recountUnread();
      }
      refresh();
      emit();
    };
    ws.onclose = () => {
      online = false;
      refresh();
      setTimeout(connect, delay);
      delay = Math.min(delay * 2, 10000);
    };
    ws.onerror = () => ws.close();
  }
  function hello() {
    if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'comms-hello', payload: { name: me.name, clientId: me.id } }));
  }

  async function api(path, body, method = 'POST') {
    const res = await fetch(path, {
      method, headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function send(text, { category = 'text', urgent = false, to = settings.to } = {}) {
    if (!me.name) { open('me', { then: () => send(text, { category, urgent, to }) }); return false; }
    try {
      await api('/api/comms', { text, category, urgent, to, from: me.name, fromId: me.id });
      flash(`Sent to ${to || 'everyone'}`, category);
      return true;
    } catch (e) {
      flash(`Not sent: ${e.message}`, 'stop');
      return false;
    }
  }
  function sendPreset(key) {
    const p = PRESETS.find((x) => x.key === key);
    return p ? send(p.text, { category: p.category, urgent: p.urgent }) : Promise.resolve(false);
  }
  async function ack(m) {
    markSeen(m.id);
    removeCard(m.id);
    recountUnread();
    try { await api(`/api/comms/${encodeURIComponent(m.id)}/ack`, { name: me.name || 'Someone', clientId: me.id }); }
    catch (e) { console.error('[comms] ack failed', e); }
  }

  /* ── Notifications (corner stack) ──────────────────────────────────────── */
  let stack = null;
  const cards = new Map(); // id → { el, timer }

  function maybeNotify(m) {
    if (!settings.notify || isMine(m) || !forMe(m) || seen.has(m.id) || ackedByMe(m)) return;
    if (now() - m.ts > NOTIFY_MAX_AGE) return;
    showCard(m);
    if (m.urgent) { buzz(); if (settings.sound) beep(); }
  }

  function showCard(m) {
    if (cards.has(m.id)) return;
    const el = h('div', `cm-card cm-c-${CATEGORY_COLOR[m.category] || 'grey'}${m.urgent ? ' cm-urgent' : ''}`);
    el.setAttribute('role', m.urgent ? 'alert' : 'status');
    const head = h('div', 'cm-card-head');
    head.append(h('span', 'cm-card-cat', categoryLabel(m.category)), h('span', 'cm-card-time', ago(m.ts)));
    const close = btn('cm-x', '×', () => { markSeen(m.id); removeCard(m.id); recountUnread(); });
    close.setAttribute('aria-label', 'Dismiss');
    head.appendChild(close);
    const foot = h('div', 'cm-card-foot');
    const acks = h('span', 'cm-card-acks');
    foot.append(acks, btn('cm-ack', 'Got it', () => ack(m)));
    el.append(head, h('div', 'cm-card-text', m.text), h('div', 'cm-card-route', route(m)), foot);
    // Unanswered urgent messages stay above routine ones.
    const urgentCards = stack.querySelectorAll('.cm-urgent:not(.cm-answered)');
    if (!m.urgent && urgentCards.length) urgentCards[urgentCards.length - 1].after(el);
    else stack.prepend(el);
    const entry = { el, timer: null, acks, m };
    cards.set(m.id, entry);
    updateCardAcks(entry);
    if (!m.urgent) armHide(entry);
    el.addEventListener('pointerenter', () => clearTimeout(entry.timer));
    el.addEventListener('pointerleave', () => { if (!m.urgent) armHide(entry); });
  }
  function armHide(entry) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => removeCard(entry.m.id), NORMAL_HIDE_MS);
  }
  function updateCardAcks(entry) {
    const names = entry.m.acks.map((a) => a.name);
    entry.acks.textContent = names.length ? `✓ ${names.join(', ')}` : '';
    entry.el.classList.toggle('cm-answered', names.length > 0);
  }
  function removeCard(id) {
    const entry = cards.get(id);
    if (!entry) return;
    cards.delete(id);
    clearTimeout(entry.timer);
    entry.el.classList.add('cm-out');
    setTimeout(() => entry.el.remove(), 180);
  }
  function clearStack() { [...cards.keys()].forEach(removeCard); }

  function onAcked(m, newAcks) {
    const entry = cards.get(m.id);
    if (entry) {
      updateCardAcks(entry);
      // Someone answered an urgent message: it can now time out like any other.
      if (m.urgent) armHide(entry);
    }
    // Receipt for the sender.
    if (isMine(m)) for (const a of newAcks) if (a.clientId !== me.id) flash(`${a.name}: got it — “${m.text}”`, m.category, 6000);
    recountUnread();
  }

  // Small transient confirmation in the corner stack.
  function flash(text, category = 'general', ms = 2600) {
    if (!stack) return;
    const el = h('div', `cm-card cm-flash cm-c-${CATEGORY_COLOR[category] || 'grey'}`, text);
    el.setAttribute('role', 'status');
    stack.prepend(el);
    setTimeout(() => { el.classList.add('cm-out'); setTimeout(() => el.remove(), 180); }, ms);
  }

  function buzz() { try { navigator.vibrate?.([200, 100, 200]); } catch {} }
  let audio = null;
  function beep() {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const t = audio.currentTime;
      [0, 0.18].forEach((offset, i) => {
        const osc = audio.createOscillator();
        const gain = audio.createGain();
        osc.frequency.value = i ? 660 : 880;
        gain.gain.setValueAtTime(0.0001, t + offset);
        gain.gain.exponentialRampToValueAtTime(0.25, t + offset + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + offset + 0.16);
        osc.connect(gain).connect(audio.destination);
        osc.start(t + offset);
        osc.stop(t + offset + 0.17);
      });
    } catch {}
  }

  function recountUnread() {
    unread = messages.filter((m) => !isMine(m) && forMe(m) && !seen.has(m.id) && !ackedByMe(m)
      && now() - m.ts < NOTIFY_MAX_AGE).length;
    document.querySelectorAll('[data-comms-open]').forEach((el) => {
      let badge = el.querySelector('.cm-badge');
      if (!badge) { badge = h('span', 'cm-badge'); el.appendChild(badge); }
      badge.textContent = unread > 9 ? '9+' : String(unread);
      badge.hidden = unread === 0;
    });
  }

  /* ── Panel ─────────────────────────────────────────────────────────────── */
  let panel = null, backdrop = null, body = null, titleEl = null, backBtn = null, toSelect = null, whoBtn = null, tabs = null, offlineNote = null;
  let view = 'home';
  let viewArg = null;
  let navStack = [];
  const mix = { dir: 'More', who: 'me', filter: '' };

  function buildPanel() {
    backdrop = h('div', 'cm-backdrop hidden');
    backdrop.addEventListener('click', close);
    panel = h('aside', 'cm-panel hidden');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Comms');

    const head = h('div', 'cm-head');
    backBtn = btn('cm-icon', null, back);
    backBtn.innerHTML = '<i class="fa-solid fa-chevron-left" aria-hidden="true"></i>';
    backBtn.setAttribute('aria-label', 'Back');
    titleEl = h('div', 'cm-title', 'Comms');
    const x = btn('cm-icon', null, close);
    x.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
    x.setAttribute('aria-label', 'Close Comms');
    head.append(backBtn, titleEl, x);

    const routeRow = h('div', 'cm-route');
    whoBtn = btn('cm-who', '', () => go('me'));
    const toLabel = h('label', 'cm-to');
    toLabel.append(h('span', 'cm-k', 'To'));
    toSelect = h('select', 'cm-select');
    toSelect.setAttribute('aria-label', 'Send to');
    toSelect.addEventListener('change', () => { settings.to = toSelect.value; store.set('to', settings.to); });
    toLabel.appendChild(toSelect);
    routeRow.append(whoBtn, toLabel);
    offlineNote = h('div', 'cm-note cm-note-warn hidden', 'Not connected to LiveControl — messages can’t be sent right now.');

    body = h('div', 'cm-body');

    tabs = h('nav', 'cm-tabs');
    [['home', 'Quick'], ['type', 'Type'], ['log', 'Log'], ['settings', 'Settings']].forEach(([id, label]) => {
      const t = btn('cm-tab', label, () => { navStack = []; go(id, null, false); });
      t.dataset.view = id;
      tabs.appendChild(t);
    });

    panel.append(head, routeRow, offlineNote, body, tabs);
    document.body.append(backdrop, panel);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.classList.contains('hidden')) close(); });
  }

  function open(target = 'home', arg = null) {
    navStack = [];
    backdrop.classList.remove('hidden');
    panel.classList.remove('hidden');
    if (!me.name && target !== 'me') go('me', { then: () => go(target, arg, false) }, false);
    else go(target, arg, false);
  }
  function close() {
    panel.classList.add('hidden');
    backdrop.classList.add('hidden');
    cancelHold();
  }
  function go(next, arg = null, push = true) {
    if (push && view !== next) navStack.push([view, viewArg]);
    view = next;
    viewArg = arg;
    if (next === 'log') {
      messages.filter(forMe).forEach((m) => { if (!seen.has(m.id)) markSeen(m.id); });
      recountUnread();
    }
    renderPanel();
    body.scrollTop = 0;
  }
  function back() {
    const prev = navStack.pop();
    if (prev) go(prev[0], prev[1], false); else go('home', null, false);
  }

  // Live updates: redraw the frame; redraw the content only where it shows
  // live data, so a half-typed message or an open sub-menu is never wiped.
  function refresh() {
    if (!panel || panel.classList.contains('hidden')) return;
    renderChrome();
    if (view === 'log' && !hold) renderBody();
  }
  function renderPanel() {
    if (!panel || panel.classList.contains('hidden')) return;
    renderChrome();
    renderBody();
  }
  function renderChrome() {
    whoBtn.replaceChildren(h('span', 'cm-k', 'From'), h('span', 'cm-v', me.name || 'Set your name'));
    // Recipients: everyone, who's online, and the last choice even if offline.
    const names = [...roster.filter((n) => !same(n, me.name))];
    if (settings.to && !names.some((n) => same(n, settings.to))) names.push(settings.to);
    const options = [['', 'Everyone'], ...names.map((n) => [n, roster.some((r) => same(r, n)) ? n : `${n} (offline)`])];
    const key = JSON.stringify(options);
    if (toSelect.dataset.key !== key) {
      toSelect.dataset.key = key;
      toSelect.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    }
    toSelect.value = settings.to;
    backBtn.style.visibility = navStack.length || !['home', 'type', 'log', 'settings'].includes(view) ? 'visible' : 'hidden';
    tabs.querySelectorAll('.cm-tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
    offlineNote.classList.toggle('hidden', online);
  }
  function renderBody() {
    cancelHold();
    body.replaceChildren();
    ({ home: renderHome, cat: renderCategory, mix: renderMix, type: renderType, log: renderLog, settings: renderSettings, me: renderMe }[view] || renderHome)();
  }

  function renderHome() {
    titleEl.textContent = 'Comms';
    const stop = presetButton(SHOW_STOP, 'cm-stop');
    body.appendChild(stop);
    const grid = h('div', 'cm-grid');
    for (const cat of CATEGORIES) {
      const tile = btn(`cm-tile cm-c-${cat.color}`, null, () => go(cat.flow || 'cat', cat.id));
      tile.append(h('span', 'cm-tile-label', cat.label));
      grid.appendChild(tile);
    }
    body.appendChild(grid);
  }

  function renderCategory() {
    const cat = CATEGORIES.find((c) => c.id === viewArg) || CATEGORIES[0];
    titleEl.textContent = cat.label;
    const grid = h('div', 'cm-grid cm-grid-items');
    PRESETS.filter((p) => p.category === cat.id).forEach((p) => grid.appendChild(presetButton(p)));
    body.appendChild(grid);
    if (PRESETS.some((p) => p.category === cat.id && p.urgent)) body.appendChild(h('div', 'cm-note', 'Red items: press and hold to send.'));
  }

  // A preset tile. Urgent ones need a press-and-hold so they can't go out by accident.
  function presetButton(p, extra = '') {
    const tile = btn(`cm-tile cm-item cm-c-${CATEGORY_COLOR[p.category] || 'grey'}${p.urgent ? ' cm-hold' : ''} ${extra}`);
    tile.append(h('span', 'cm-tile-label', p.label || p.text));
    if (p.urgent) {
      tile.append(h('span', 'cm-tile-sub', 'Hold to send'), h('span', 'cm-hold-fill'));
      bindHold(tile, () => sendAndClose(p.text, p));
    } else {
      tile.addEventListener('click', () => sendAndClose(p.text, p));
    }
    return tile;
  }
  async function sendAndClose(text, opts) {
    if (await send(text, { category: opts.category, urgent: opts.urgent })) close();
  }

  let hold = null;
  function bindHold(el, fire) {
    const start = (e) => {
      if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
      if (e.type === 'keydown' && e.repeat) { e.preventDefault(); return; }
      e.preventDefault();
      cancelHold();
      el.classList.add('cm-holding');
      hold = { el, timer: setTimeout(() => { el.classList.remove('cm-holding'); hold = null; fire(); }, 900) };
    };
    const stop = () => { if (hold?.el === el) cancelHold(); };
    el.addEventListener('pointerdown', start);
    el.addEventListener('keydown', start);
    ['pointerup', 'pointerleave', 'pointercancel', 'keyup', 'blur'].forEach((ev) => el.addEventListener(ev, stop));
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  function cancelHold() {
    if (!hold) return;
    clearTimeout(hold.timer);
    hold.el.classList.remove('cm-holding');
    hold = null;
  }

  function possessive(name) { return /s$/i.test(name) ? `${name}’` : `${name}’s`; }

  function renderMix() {
    titleEl.textContent = 'My Mix';
    const seg = (options, value, onPick, cls = '') => {
      const row = h('div', `cm-seg ${cls}`);
      options.forEach(([val, label]) => {
        const b = btn(`cm-seg-btn${val === value ? ' active' : ''}`, label, () => { onPick(val); renderPanel(); });
        b.setAttribute('aria-pressed', String(val === value));
        row.appendChild(b);
      });
      return row;
    };
    body.appendChild(seg([['More', 'More +'], ['Less', 'Less −']], mix.dir, (v) => { mix.dir = v; }, 'cm-seg-big'));
    body.appendChild(h('div', 'cm-label', 'In whose ears'));
    body.appendChild(seg([['me', me.name ? `Mine (${me.name})` : 'Mine'], ...MIX_WHO.filter((w) => !same(w, me.name)).map((w) => [w, w])], mix.who, (v) => { mix.who = v; }, 'cm-seg-wrap'));

    const ears = mix.who === 'me' ? (me.name ? `${possessive(me.name)} ears` : 'my ears') : `${mix.who} ears`;
    const sendTrack = (track) => {
      const what = track === 'Me' ? (mix.who === 'me' ? 'me' : (me.name || 'me')) : track;
      sendAndClose(`${mix.dir} ${what} in ${ears}`, { category: 'mix' });
    };
    const trackGrid = (list) => {
      const grid = h('div', 'cm-grid cm-grid-tracks');
      list.forEach((t) => grid.appendChild(btn('cm-tile cm-track cm-c-blue', t, () => sendTrack(t))));
      return grid;
    };
    body.appendChild(h('div', 'cm-label', `Tap what you want ${mix.dir === 'More' ? 'more' : 'less'} of`));
    body.appendChild(trackGrid(MIX_COMMON));

    body.appendChild(h('div', 'cm-label', 'From the Live session'));
    if (!sessionTracks) {
      body.appendChild(h('div', 'cm-note', 'Loading tracks…'));
      loadTracks();
      return;
    }
    if (!sessionTracks.length) { body.appendChild(h('div', 'cm-note', 'No tracks found in the Live set.')); return; }
    if (sessionTracks.length > 12) {
      const filter = h('input', 'cm-input');
      filter.type = 'search';
      filter.placeholder = 'Filter tracks…';
      filter.value = mix.filter;
      body.appendChild(filter);
      const holder = h('div');
      const draw = () => {
        const q = mix.filter.toLowerCase();
        holder.replaceChildren(trackGrid(sessionTracks.filter((t) => t.toLowerCase().includes(q))));
      };
      filter.addEventListener('input', () => { mix.filter = filter.value; draw(); });
      body.appendChild(holder);
      draw();
    } else body.appendChild(trackGrid(sessionTracks));
  }
  async function loadTracks() {
    try { sessionTracks = (await api('/api/comms/tracks', undefined, 'GET')).tracks || []; }
    catch { sessionTracks = []; }
    renderPanel();
  }

  function renderType() {
    titleEl.textContent = 'Type a message';
    const area = h('textarea', 'cm-input cm-textarea');
    area.maxLength = 200;
    area.rows = 3;
    area.placeholder = 'Message…';
    const urgentRow = h('label', 'cm-check');
    const urgent = h('input');
    urgent.type = 'checkbox';
    urgentRow.append(urgent, document.createTextNode(' Urgent (stays on screen until answered)'));
    const sendBtn = btn('cm-send', 'Send', async () => {
      const text = area.value.trim();
      if (!text) { area.focus(); return; }
      if (await send(text, { category: 'text', urgent: urgent.checked })) { area.value = ''; close(); }
    });
    area.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendBtn.click(); } });
    body.append(area, urgentRow, sendBtn);
    setTimeout(() => area.focus(), 50);
  }

  function renderLog() {
    titleEl.textContent = 'Message log';
    const list = messages.filter(forMe).slice().reverse();
    if (!list.length) { body.appendChild(h('div', 'cm-note', 'No messages yet.')); return; }
    for (const m of list) {
      const row = h('div', `cm-log cm-c-${CATEGORY_COLOR[m.category] || 'grey'}${m.urgent ? ' cm-urgent-log' : ''}`);
      const head = h('div', 'cm-log-head');
      head.append(h('span', null, route(m)), h('span', null, ago(m.ts)));
      row.append(head, h('div', 'cm-log-text', m.text));
      const foot = h('div', 'cm-log-foot');
      foot.appendChild(h('span', 'cm-card-acks', m.acks.length ? `✓ ${m.acks.map((a) => a.name).join(', ')}` : (isMine(m) ? 'Not answered yet' : '')));
      if (!isMine(m) && !ackedByMe(m)) foot.appendChild(btn('cm-ack', 'Got it', () => ack(m)));
      row.appendChild(foot);
      body.appendChild(row);
    }
    body.appendChild(btn('cm-link', 'Clear the log for everyone', async (e) => {
      const b = e.currentTarget;
      if (b.dataset.armed !== '1') { b.dataset.armed = '1'; b.textContent = 'Tap again to clear for everyone'; return; }
      try { await api('/api/comms', undefined, 'DELETE'); } catch (err) { flash(`Couldn’t clear: ${err.message}`, 'stop'); }
    }));
  }

  function renderSettings() {
    titleEl.textContent = 'Comms settings';
    const toggle = (key, label, note) => {
      const row = h('label', 'cm-check');
      const input = h('input');
      input.type = 'checkbox';
      input.checked = settings[key];
      input.addEventListener('change', () => {
        settings[key] = input.checked;
        store.set(key, input.checked ? '1' : '0');
        if (key === 'notify' && !input.checked) clearStack();
        recountUnread();
      });
      row.append(input, document.createTextNode(' ' + label));
      body.appendChild(row);
      if (note) body.appendChild(h('div', 'cm-note', note));
    };
    body.appendChild(btn('cm-tile cm-c-grey cm-wide', me.name ? `Your name: ${me.name} — change` : 'Set your name', () => go('me')));
    toggle('notify', 'Show message pop-ups on this screen');
    toggle('seeAll', 'Show messages sent to anyone (not only to me and everyone)', 'Useful for a stage manager or a crew display.');
    toggle('sound', 'Beep for urgent messages', 'Plays through this device’s audio output — leave off on the computer feeding the PA.');
    body.appendChild(h('div', 'cm-note', 'These settings apply to this device only.'));
  }

  function renderMe() {
    titleEl.textContent = 'Who are you?';
    body.appendChild(h('div', 'cm-note', 'Your name is shown on the messages you send, and lets others send messages to you.'));
    const input = h('input', 'cm-input');
    input.maxLength = 40;
    input.placeholder = 'Name or role (e.g. Drums, FOH)';
    input.value = me.name;
    const save = (name) => {
      const clean = name.replace(/\s+/g, ' ').trim().slice(0, 40);
      if (!clean) { input.focus(); return; }
      me.name = clean;
      store.set('name', clean);
      hello();
      recountUnread();
      const then = viewArg?.then;
      if (then) then(); else back();
    };
    const grid = h('div', 'cm-grid cm-grid-tracks');
    ROLES.forEach((r) => grid.appendChild(btn(`cm-tile cm-track cm-c-grey${same(r, me.name) ? ' active' : ''}`, r, () => save(r))));
    const row = h('div', 'cm-inline');
    row.append(input, btn('cm-send', 'Save', () => save(input.value)));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(input.value); });
    body.append(grid, h('div', 'cm-label', 'Or type a name'), row);
  }

  /* ── Init ──────────────────────────────────────────────────────────────── */
  function init() {
    stack = h('div', 'cm-stack');
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
    buildPanel();
    // Pages put [data-comms-open] on their own button; otherwise add one.
    if (!document.querySelector('[data-comms-open]')) {
      const fab = btn('cm-fab', 'Comms');
      fab.setAttribute('data-comms-open', '');
      document.body.appendChild(fab);
    }
    document.addEventListener('click', (e) => {
      const opener = e.target.closest('[data-comms-open]');
      if (opener) { e.preventDefault(); open(); }
    });
    setInterval(() => {
      cards.forEach((entry) => { const t = entry.el.querySelector('.cm-card-time'); if (t) t.textContent = ago(entry.m.ts); });
    }, 15000);
    recountUnread();
    connect();
  }

  window.LCComms = {
    open: (v, a) => open(v, a),
    presets: PRESETS,
    send, sendPreset,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    messages: () => messages,
    visibleMessages: () => messages.filter(forMe),
    me: () => ({ ...me }),
    categoryColor: (id) => CATEGORY_COLOR[id] || 'grey',
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
