/**
 * canvas.js — the /canvas page: user-built views (big transport buttons,
 * full-screen progress, metronome, large lyrics, crew displays …).
 *
 * Canvases are stored on the host (canvases.json via /api/canvases), never
 * in the browser. Edits autosave; every device showing a canvas gets the
 * change over the WebSocket ("canvas" messages).
 *
 * Canvas: { id, name, columns, rows, locked, widgets: [{ id, type, x, y, w, h, options }] }
 * Times in state.setlist are seconds; lyrics are in beats (see REFERENCES.md).
 */

/* ── Small helpers ───────────────────────────────────────────────────────── */
const $ = (id) => document.getElementById(id);
function h(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
const clone = (value) => JSON.parse(JSON.stringify(value));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);

function formatTime(secs) {
  if (secs == null || !Number.isFinite(secs)) return '--:--';
  const s = Math.max(0, Math.floor(secs));
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}

function showToast(message, kind = 'error') {
  const container = $('toast-container');
  const el = h('div', `toast${kind === 'info' ? ' toast--info' : ''}`, message);
  container.appendChild(el);
  setTimeout(() => { el.classList.add('toast--out'); setTimeout(() => el.remove(), 200); }, 3200);
}

async function api(method, path, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined) opts.body = JSON.stringify(body);
  try {
    const res = await fetch(path, opts);
    let data;
    try { data = await res.json(); } catch { data = { ok: res.ok }; }
    if (!res.ok || data.ok === false) return { ok: false, error: data.error || `Request failed (${res.status})` };
    return data;
  } catch (e) {
    return { ok: false, error: 'Could not reach LiveControl' };
  }
}
// Fire-and-forget control requests (play, jump…): report failures as toasts.
async function command(path, body) {
  const res = await api('POST', path, body);
  if (!res.ok) showToast(res.error);
  return res;
}

/* In-page dialogs: window.prompt/confirm do nothing in the Mac app's web view. */
function dialog({ title, message = '', input = null, okLabel = 'OK', danger = false }) {
  return new Promise((resolve) => {
    const modal = h('div', 'modal cv-dialog');
    const backdrop = h('div', 'modal-backdrop');
    const card = h('div', 'modal-card');
    card.appendChild(h('p', 'modal-title', title));
    if (message) card.appendChild(h('p', 'cv-dialog-msg', message));
    let field = null;
    if (input !== null) {
      field = h('input');
      field.type = 'text';
      field.maxLength = 80;
      field.value = input;
      card.appendChild(field);
    }
    const actions = h('div', 'modal-actions');
    const cancel = h('button', 'btn-secondary', 'Cancel');
    const ok = h('button', danger ? 'btn-primary btn-danger' : 'btn-primary', okLabel);
    actions.append(cancel, ok);
    card.appendChild(actions);
    modal.append(backdrop, card);
    document.body.appendChild(modal);
    const done = (value) => { modal.remove(); resolve(value); };
    cancel.onclick = backdrop.onclick = () => done(null);
    ok.onclick = () => done(field ? field.value : true);
    modal.addEventListener('keydown', (e) => {
      // Escape stays inside the dialog (doesn't also leave edit mode), and
      // Enter only confirms from the text field — Enter on Cancel cancels.
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
      if (e.key === 'Enter' && field && e.target === field) { e.preventDefault(); ok.click(); }
    });
    (field || ok).focus();
    if (field) field.select();
  });
}

/* ── Live state (from the WebSocket) ─────────────────────────────────────── */
let state = {
  connected: false, isPlaying: false, tempo: 120, currentBeat: 0, currentTime: 0,
  signatureNumerator: 4, signatureDenominator: 4, setlist: [], activeSongIndex: -1,
  activeSectionIndex: -1, loop: null, pendingJump: null,
};
let stateRx = performance.now();
let lyrics = { tracks: [] };
let wsOpen = false;

// Everything widgets need for one frame, computed once.
function makeContext() {
  const tempo = Number(state.tempo) > 0 ? Number(state.tempo) : 120;
  const elapsed = state.isPlaying ? Math.min((performance.now() - stateRx) / 1000, 0.5) : 0;
  const rawBeat = Number.isFinite(state.currentBeat) ? state.currentBeat : (state.currentTime * tempo) / 60;
  const beat = Math.max(0, rawBeat + elapsed * tempo / 60);
  const seconds = Math.max(0, (state.currentTime || 0) + elapsed);
  const setlist = state.setlist || [];
  const song = setlist[state.activeSongIndex] || null;
  const sectionIndex = song ? state.activeSectionIndex : -1;
  const section = song?.sections?.[sectionIndex] || null;
  const duration = song ? (song.displayDuration ?? song.duration) : null;
  const songEnd = song && duration != null ? song.time + duration : null;
  const nextSection = song ? song.sections?.[sectionIndex + 1] || null : null;
  const sectionEnd = section ? (nextSection?.time ?? songEnd) : null;
  const visible = setlist.filter((s) => !s.excluded);
  const vi = song ? visible.indexOf(song) : -1;
  return {
    tempo, beat, seconds, setlist, visible, song, section, sectionIndex, nextSection,
    duration, songEnd, sectionEnd,
    // Numbered like the setlist page: [nosong] items (interludes…) don't count.
    songNumber: vi >= 0 && !song.nosong ? visible.slice(0, vi + 1).filter((s) => !s.nosong).length : null,
    nextSong: song ? (vi >= 0 ? visible[vi + 1] : null) || null : visible[0] || null,
    prevSong: vi > 0 ? visible[vi - 1] : null,
    sigNum: Math.min(16, Math.max(1, Math.round(state.signatureNumerator) || 4)),
    sigDen: Math.max(1, Math.round(state.signatureDenominator) || 4),
  };
}

/* ── Text fitting ────────────────────────────────────────────────────────── */
// Grows text to the largest size that fits its box. Re-fits on resize and
// when the text's length changes (not on every digit, so numbers don't jitter).
const fitters = new Set();
const resizeObserver = new ResizeObserver((entries) => {
  for (const entry of entries) entry.target._fitter?.refit();
});
// Web fonts arrive after first paint and change text metrics.
document.fonts?.ready.then(() => fitters.forEach((f) => f.refit()));

class Fitter {
  constructor(parent, { wrap = true, mono = false, align = 'center', box = null } = {}) {
    this.box = box || h('div', 'cv-fit-box');
    this.node = h('div', `cv-fit${wrap ? '' : ' nowrap'}${mono ? ' mono' : ''}${align !== 'center' ? ' ' + align : ''}`);
    this.box.appendChild(this.node);
    if (!box) parent.appendChild(this.box);
    this.box._fitter = this;
    this.scale = 1;
    this.text = null;
    this.len = -1;
    resizeObserver.observe(this.box);
    fitters.add(this);
  }
  set(text, render = null) {
    text = String(text ?? '');
    if (text === this.text) return;
    this.text = text;
    if (render) { this.node.replaceChildren(); render(text, this.node); } else this.node.textContent = text;
    if (text.length !== this.len) { this.len = text.length; this.refit(); }
  }
  // Placeholders ("—", "Ready", "LOOP OFF") stay small and grey instead of
  // being blown up to fill the box.
  dim(on) {
    on = !!on;
    if (on === this.dimmed) return;
    this.dimmed = on;
    this.node.classList.toggle('dim', on);
    this.refit();
  }
  refit() {
    const bw = this.box.clientWidth, bh = this.box.clientHeight;
    if (!bw || !bh) return;
    let lo = 6, hi = Math.max(10, bh * 1.1);
    for (let i = 0; i < 12; i++) {
      const mid = (lo + hi) / 2;
      this.node.style.fontSize = mid + 'px';
      if (this.node.scrollWidth <= bw + 0.5 && this.node.scrollHeight <= bh + 0.5) lo = mid; else hi = mid;
    }
    const placeholder = this.dimmed && this.len <= 2 ? 0.35 : 1;
    this.node.style.fontSize = Math.max(6, lo * this.scale * placeholder) + 'px';
  }
  destroy() { resizeObserver.unobserve(this.box); fitters.delete(this); }
}

// **bold**, *italic* and "\" line breaks (same rules as the lyrics page).
function renderInline(text, parent) {
  text.split(/\s*\\\s*/).forEach((row, i) => {
    if (i > 0) parent.appendChild(document.createElement('br'));
    for (const part of row.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/)) {
      if (!part) continue;
      if (/^\*\*[^*]+\*\*$/.test(part)) parent.appendChild(h('strong', null, part.slice(2, -2)));
      else if (/^\*[^*]+\*$/.test(part)) parent.appendChild(h('em', null, part.slice(1, -1)));
      else parent.appendChild(document.createTextNode(part));
    }
  });
}

/* ── Widget registry ─────────────────────────────────────────────────────── */
const ICONS = {
  play: '<path d="M8 5v14l11-7z"/>',
  stop: '<rect x="6" y="6" width="12" height="12"/>',
  loop: '<path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/>',
  prev: '<path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/>',
  next: '<path d="M6 18l8.5-6L6 6v12zm2.5-6 5.5 3.9V8.1z"/><path d="M16 6h2v12h-2z"/>',
  prevSong: '<path d="M11 18V6l-8.5 6 8.5 6zm.5-6 8.5 6V6l-8.5 6z"/>',
  nextSong: '<path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z"/>',
  comms: '<path d="M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm0 14H5.17L4 17.17V4h16v12z"/>',
  alert: '<path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"/>',
};

const COLOR_CHOICES = [
  ['', 'Theme accent'], ['red', 'Red'], ['orange', 'Orange'], ['yellow', 'Yellow'], ['green', 'Green'],
  ['teal', 'Teal'], ['blue', 'Blue'], ['purple', 'Purple'], ['pink', 'Pink'],
];
const SIZE_CHOICES = [['1', 'Fit'], ['0.8', 'Large'], ['0.6', 'Medium'], ['0.4', 'Small']];

// Shared option fields (added to the settings panel where relevant).
const F = {
  label: { key: 'label', type: 'text', label: 'Label (blank = default)' },
  showLabel: { key: 'showLabel', type: 'check', label: 'Show label' },
  color: { key: 'color', type: 'select', label: 'Colour', choices: COLOR_CHOICES },
  size: { key: 'textScale', type: 'select', label: 'Text size', choices: SIZE_CHOICES },
};

function canAct() { return !editing && !current?.locked; }

// Button-style widget factory.
function button({ name, label, icon, desc, action, isOn = null, size = [3, 2], group = 'Controls', defaults = {}, fields = [] }) {
  return {
    name, group, desc, size, kind: 'button',
    defaults: { label: '', showLabel: false, color: '', showText: true, ...defaults },
    fields: [F.label, { key: 'showText', type: 'check', label: 'Show text on button' }, F.color, ...fields],
    create(body, w, frame) {
      const btn = h('button', 'cv-button');
      btn.type = 'button';
      body.appendChild(btn);
      let lastKey = null;
      btn.addEventListener('click', () => { if (canAct()) action(makeContext(), w); });
      return {
        update(ctx) {
          const on = isOn ? isOn(ctx) : false;
          const ic = typeof icon === 'function' ? icon(ctx, w) : icon;
          const text = w.options.label || (typeof label === 'function' ? label(ctx, w) : label);
          const key = `${on}|${ic}|${text}|${w.options.showText}`;
          if (key === lastKey) return;
          lastKey = key;
          frame.classList.toggle('on', on);
          btn.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[ic]}</svg>`;
          if (w.options.showText !== false) btn.appendChild(h('span', null, text));
          btn.setAttribute('aria-label', text);
        },
      };
    },
  };
}

async function jumpToSong(song, ctx) {
  if (!song) { showToast('No song to jump to', 'info'); return; }
  if (state.isPlaying) {
    const ok = await dialog({ title: 'Jump to song?', message: song.name, okLabel: 'Jump' });
    if (!ok) return;
  }
  command(`/api/jump/song/${encodeURIComponent(song.id)}`);
}

function toggleLoop(ctx) {
  if (state.loop?.active) return command('/api/loop', { active: false });
  if (!ctx.song) { showToast('Start a song before enabling a loop', 'info'); return; }
  command('/api/loop', { songId: ctx.song.id, sectionId: ctx.section?.id || null });
}

// Text widget factory: a caption + one auto-fitted value.
function textWidget({ name, group, desc, size = [4, 2], defaults = {}, fields = [], text, wrap = true, mono = false, dim = null, extra = null }) {
  return {
    name, group, desc, size,
    defaults: { label: '', showLabel: true, color: '', textScale: '1', ...defaults },
    fields: [F.label, F.showLabel, F.color, F.size, ...fields],
    create(body, w, frame) {
      const fit = new Fitter(body, { wrap, mono, align: w.options.align || 'center' });
      fit.scale = Number(w.options.textScale) || 1;
      return {
        update(ctx) {
          fit.set(text(ctx, w));
          if (dim) fit.dim(dim(ctx, w));
          if (extra) extra(ctx, w, frame);
        },
        destroy() { fit.destroy(); },
      };
    },
  };
}

const WIDGETS = {
  /* Controls */
  play: button({
    name: 'Play / Stop', desc: 'Toggles playback', icon: (c) => state.isPlaying ? 'stop' : 'play',
    label: () => state.isPlaying ? 'Stop' : 'Play', isOn: () => state.isPlaying,
    action: () => command(state.isPlaying ? '/api/stop' : '/api/play'),
  }),
  stop: button({ name: 'Stop', desc: 'Stops playback', icon: 'stop', label: 'Stop', action: () => command('/api/stop') }),
  loop: button({
    name: 'Loop', desc: 'Loop the current section on/off', icon: 'loop',
    label: () => state.loop?.active ? 'Loop on' : 'Loop', isOn: () => !!state.loop?.active,
    action: (ctx) => toggleLoop(ctx),
  }),
  'prev-cue': button({ name: 'Previous cue', desc: 'Jump to the previous locator', icon: 'prev', label: 'Prev cue', action: () => command('/api/prev-cue') }),
  'next-cue': button({ name: 'Next cue', desc: 'Jump to the next locator', icon: 'next', label: 'Next cue', action: () => command('/api/next-cue') }),
  'prev-song': button({ name: 'Previous song', desc: 'Jump to the previous setlist song', icon: 'prevSong', label: 'Prev song', action: (ctx) => jumpToSong(ctx.prevSong, ctx) }),
  'next-song': button({ name: 'Next song', desc: 'Jump to the next setlist song', icon: 'nextSong', label: 'Next song', action: (ctx) => jumpToSong(ctx.nextSong, ctx) }),

  /* Song info */
  song: textWidget({
    name: 'Song title', group: 'Song', desc: 'Current song name', size: [8, 2],
    defaults: { showNumber: false }, fields: [{ key: 'showNumber', type: 'check', label: 'Show setlist number' }],
    text: (c, w) => c.song ? `${w.options.showNumber && c.songNumber ? c.songNumber + '. ' : ''}${c.song.name}` : 'Ready',
    dim: (c) => !c.song,
  }),
  section: textWidget({
    name: 'Section', group: 'Song', desc: 'Current section name', size: [6, 2],
    text: (c) => c.section?.name || '—', dim: (c) => !c.section,
  }),
  next: textWidget({
    name: 'Up next', group: 'Song', desc: 'Next section, next song or a queued jump', size: [6, 2],
    defaults: { mode: 'auto' },
    fields: [{ key: 'mode', type: 'select', label: 'Show', choices: [['auto', 'Next section, then next song'], ['song', 'Next song only']] }],
    text: (c, w) => {
      if (state.pendingJump) {
        const p = state.pendingJump;
        return `Queued: ${p.sectionName ? `${p.songName} · ${p.sectionName}` : p.songName}`;
      }
      if (w.options.mode !== 'song' && c.nextSection) return c.nextSection.name;
      return c.nextSong ? c.nextSong.name : 'End of set';
    },
    dim: (c, w) => !state.pendingJump && !(w.options.mode !== 'song' && c.nextSection) && !c.nextSong,
  }),
  notes: {
    name: 'Song notes', group: 'Song', desc: 'Notes saved for the current song', size: [4, 3],
    defaults: { label: '', showLabel: true, color: '', fontSize: '22' },
    fields: [F.label, F.showLabel, F.color, { key: 'fontSize', type: 'select', label: 'Text size', choices: [['16', 'Small'], ['22', 'Medium'], ['30', 'Large'], ['42', 'Huge']] }],
    create(body, w) {
      const box = h('div', 'cv-notes');
      box.style.fontSize = (Number(w.options.fontSize) || 22) + 'px';
      body.appendChild(box);
      let last = null;
      return {
        update(c) {
          const text = c.song ? (c.song.notes || 'No notes for this song') : '';
          if (text === last) return;
          last = text;
          box.textContent = text;
          box.style.color = c.song?.notes ? '' : 'var(--text3)';
        },
      };
    },
  },
  setlist: {
    name: 'Setlist', group: 'Song', desc: 'The running order; optional tap-to-jump', size: [4, 6],
    defaults: { label: '', showLabel: true, color: '', allowJump: false, showDurations: true },
    fields: [F.label, F.showLabel, F.color,
      { key: 'allowJump', type: 'check', label: 'Tap a song to jump to it' },
      { key: 'showDurations', type: 'check', label: 'Show durations' }],
    create(body, w) {
      const list = h('div', 'cv-setlist');
      body.appendChild(list);
      let key = null, activeId = undefined;
      return {
        update(c) {
          const k = JSON.stringify(c.visible.map((s) => [s.id, s.name, s.listedSec, s.durationOverride]));
          if (k !== key) {
            key = k;
            activeId = undefined;
            let n = 0;
            list.replaceChildren(...c.visible.map((song) => {
              const row = h('div', `cv-setlist-row${w.options.allowJump ? ' clickable' : ''}`);
              row.dataset.id = song.id;
              row.append(h('span', 'cv-setlist-num', song.nosong ? '·' : String(++n)), h('span', 'cv-setlist-name', song.name));
              if (w.options.showDurations !== false) row.appendChild(h('span', 'cv-setlist-dur', formatTime(song.durationOverride ?? song.listedSec ?? song.displayDuration ?? song.duration)));
              if (w.options.allowJump) row.addEventListener('click', () => { if (canAct()) jumpToSong(song, c); });
              return row;
            }));
          }
          const id = c.song?.id || null;
          if (id !== activeId) {
            activeId = id;
            for (const row of list.children) row.classList.toggle('active', row.dataset.id === id);
            list.querySelector('.active')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
          }
        },
      };
    },
  },

  /* Timing */
  'song-progress': progressWidget('Song progress', 'How far through the current song', 'song'),
  'section-progress': progressWidget('Section progress', 'How far through the current section', 'section'),
  remaining: textWidget({
    name: 'Time remaining', group: 'Timing', desc: 'Big countdown to the end of the song or section', size: [4, 2], mono: true, wrap: false,
    defaults: { target: 'song' },
    fields: [{ key: 'target', type: 'select', label: 'Count down to', choices: [['song', 'End of song'], ['section', 'End of section']] }],
    text: (c, w) => {
      const end = w.options.target === 'section' ? c.sectionEnd : c.songEnd;
      return end == null ? '--:--' : '-' + formatTime(Math.max(0, end - c.seconds));
    },
  }),
  metronome: {
    name: 'Visual metronome', group: 'Timing', desc: 'Beat pips, a full-widget flash or a big beat number', size: [6, 2],
    defaults: { label: '', showLabel: false, color: '', style: 'pips' },
    fields: [F.label, F.showLabel, F.color, { key: 'style', type: 'select', label: 'Style', choices: [['pips', 'Beat pips'], ['flash', 'Flash on every beat'], ['number', 'Big beat number']] }],
    create(body, w) {
      const style = w.options.style || 'pips';
      let pips = null, flash = null, fit = null, lastKey = '';
      if (style === 'pips') { pips = h('div', 'cv-metro-pips'); body.appendChild(pips); }
      if (style === 'flash') { flash = h('div', 'cv-metro-flash'); body.appendChild(flash); }
      if (style !== 'pips') fit = new Fitter(body, { wrap: false, mono: true });
      return {
        update(c) {
          const beatLen = 4 / c.sigDen, barLen = c.sigNum * beatLen;
          const inBar = Math.min(c.sigNum, Math.floor((c.beat % barLen) / beatLen) + 1);
          const frac = (c.beat % beatLen) / beatLen;
          if (pips) {
            if (pips.children.length !== c.sigNum) {
              pips.replaceChildren(...Array.from({ length: c.sigNum }, (_, i) => h('div', 'cv-metro-pip', String(i + 1))));
              lastKey = '';
            }
            const key = state.isPlaying ? String(inBar) : '';
            if (key !== lastKey) {
              lastKey = key;
              [...pips.children].forEach((pip, i) => {
                pip.classList.toggle('on', state.isPlaying && i + 1 === inBar);
                pip.classList.toggle('down', i === 0);
              });
            }
          }
          if (flash) {
            flash.classList.toggle('down', inBar === 1);
            flash.style.opacity = state.isPlaying ? String(Math.max(0, 0.85 * (1 - frac / 0.6))) : '0';
          }
          if (fit) { fit.set(state.isPlaying ? String(inBar) : '–'); fit.dim(!state.isPlaying); }
        },
        destroy() { fit?.destroy(); },
      };
    },
  },
  position: textWidget({
    name: 'Position', group: 'Timing', desc: 'Bar.beat and/or song time', size: [3, 1], mono: true, wrap: false,
    defaults: { show: 'bars' },
    fields: [{ key: 'show', type: 'select', label: 'Show', choices: [['bars', 'Bar.Beat'], ['time', 'Time'], ['both', 'Both']] }],
    text: (c, w) => {
      const beatLen = 4 / c.sigDen, barLen = c.sigNum * beatLen;
      const bars = `${Math.floor(c.beat / barLen) + 1}.${Math.min(c.sigNum, Math.floor((c.beat % barLen) / beatLen) + 1)}`;
      const time = formatTime(c.seconds);
      return w.options.show === 'time' ? time : w.options.show === 'both' ? `${bars}  ${time}` : bars;
    },
  }),
  tempo: textWidget({
    name: 'Tempo', group: 'Timing', desc: 'BPM and time signature', size: [3, 1], mono: true, wrap: false,
    defaults: { showSig: true },
    fields: [{ key: 'showSig', type: 'check', label: 'Show time signature' }],
    text: (c, w) => `${Math.round(c.tempo * 10) / 10} BPM${w.options.showSig !== false ? `  ${c.sigNum}/${c.sigDen}` : ''}`,
  }),
  clock: textWidget({
    name: 'Clock', group: 'Timing', desc: 'Time of day on this device', size: [3, 1], mono: true, wrap: false,
    defaults: { seconds: false, hour12: false },
    fields: [{ key: 'seconds', type: 'check', label: 'Show seconds' }, { key: 'hour12', type: 'check', label: '12-hour clock' }],
    text: (c, w) => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: w.options.seconds ? '2-digit' : undefined, hour12: !!w.options.hour12 }),
  }),

  /* Show */
  lyrics: {
    name: 'Lyrics', group: 'Show', desc: 'Current lyric line, large, with the next line below', size: [12, 4],
    defaults: { label: '', showLabel: false, color: '', track: '', showNext: true },
    fields: [F.label, F.showLabel, F.color,
      { key: 'track', type: 'text', label: 'Lyrics track (blank = first)' },
      { key: 'showNext', type: 'check', label: 'Show next line' }],
    create(body, w) {
      const wrap = h('div', 'cv-lyrics');
      body.appendChild(wrap);
      const cur = new Fitter(wrap);
      let next = null;
      if (w.options.showNext !== false) {
        const box = h('div', 'cv-fit-box cv-lyrics-next');
        wrap.appendChild(box);
        next = new Fitter(wrap, { box });
      }
      return {
        update(c) {
          const { line, upcoming, gap } = lyricAt(c, w.options.track);
          cur.set(gap ? '• • •' : (line?.text || ''), gap ? null : renderInline);
          cur.dim(gap);
          next?.set(upcoming?.text || '', renderInline);
        },
        destroy() { cur.destroy(); next?.destroy(); },
      };
    },
  },
  note: textWidget({
    name: 'Note', group: 'Show', desc: 'Note markers (“!! TUNE DOWN !!”): the current note, or the next one with a bar countdown', size: [6, 2],
    defaults: { showLabel: false, showUpcoming: true },
    fields: [{ key: 'showUpcoming', type: 'check', label: 'Announce upcoming notes (16 bars ahead)' }],
    text: (c, w) => {
      if (state.activeNote) return state.activeNote.text;
      const next = w.options.showUpcoming !== false && state.upcomingNote;
      if (!next) return '';
      const beatsPerBar = (state.signatureNumerator || 4) * (4 / (state.signatureDenominator || 4));
      const bars = Math.max(1, Math.ceil(((next.time - c.seconds) * c.tempo / 60) / beatsPerBar - 1e-6));
      return `${next.text} · in ${bars} bar${bars === 1 ? '' : 's'}`;
    },
    dim: (c, w) => !state.activeNote && !(w.options.showUpcoming !== false && state.upcomingNote),
    extra: (c, w, frame) => {
      frame.classList.toggle('on', !!state.activeNote);
      frame.classList.toggle('upcoming', !state.activeNote && w.options.showUpcoming !== false && !!state.upcomingNote);
    },
  }),
  'loop-indicator': textWidget({
    name: 'Loop indicator', group: 'Show', desc: 'Large, pulsing loop status (optionally tap to toggle)', size: [4, 2], wrap: false,
    defaults: { tapToggle: false, showLabel: false },
    fields: [{ key: 'tapToggle', type: 'check', label: 'Tap to toggle the loop' }],
    text: (c) => {
      if (!state.loop?.active) return 'LOOP OFF';
      const song = state.setlist.find((s) => s.id === state.loop.songId);
      const sec = song?.sections?.find((s) => s.id === state.loop.sectionId);
      return `LOOP · ${sec?.name || song?.name || ''}`;
    },
    dim: () => !state.loop?.active,
    extra: (c, w, frame) => {
      frame.classList.toggle('on', !!state.loop?.active);
      if (!frame._loopTap) {
        frame._loopTap = true;
        frame.addEventListener('click', () => { if (w.options.tapToggle && canAct()) toggleLoop(makeContext()); });
      }
    },
  }),
  status: textWidget({
    name: 'Status', group: 'Show', desc: 'Playing / stopped / disconnected', size: [3, 1], wrap: false,
    text: () => !wsOpen || !state.connected ? 'OFFLINE' : state.isPlaying ? '● PLAYING' : '■ STOPPED',
    extra: (c, w, frame) => {
      frame.classList.toggle('playing', wsOpen && state.connected && state.isPlaying);
      frame.classList.toggle('offline', !wsOpen || !state.connected);
    },
  }),
  text: textWidget({
    name: 'Text', group: 'Show', desc: 'Your own fixed text', size: [4, 1],
    defaults: { text: 'Text', showLabel: false, align: 'center' },
    fields: [{ key: 'text', type: 'textarea', label: 'Text' },
      { key: 'align', type: 'select', label: 'Align', choices: [['center', 'Centre'], ['left', 'Left'], ['right', 'Right']] }],
    text: (c, w) => w.options.text ?? '',
  }),
};

/* Mixer widget (mixer-core.js provides window.LCMixer).
 * Choices are saved by name — the in-ear mix (return track), tracks and
 * +CONTROL parameters — because Live's internal ids change between launches. */
const paramName = (c, p) => `${c.track}/${c.device}/${p.name}`;

function resolveMixerChoice(m, opts) {
  const mixName = String(opts.mix || '');
  const ret = (mixName && m.returns.find((r) => r.name === mixName)) || m.returns[0] || null;
  const items = [];
  for (const it of Array.isArray(opts.items) ? opts.items : []) {
    if (it.startsWith('send:')) {
      const t = m.tracks.find((x) => x.name === it.slice(5));
      if (t) items.push(`send:${t.key}`);
    } else if (it.startsWith('param:')) {
      for (const c of m.controls) for (const p of c.params) if (paramName(c, p) === it.slice(6)) items.push(`param:${p.key}`);
    }
  }
  return { returnIndex: ret?.index ?? null, items: items.length ? items : null };
}

async function mixerPicker(container, widget, apply) {
  container.replaceChildren(h('p', 'cv-hint', 'Loading the mixer from Live…'));
  let m;
  try { m = await window.LCMixer.load(); }
  catch (e) { container.replaceChildren(h('p', 'cv-hint', `Mixer unavailable: ${e.message}`)); return; }
  const opts = withDefaults(widget);
  const chosen = new Set(Array.isArray(opts.items) ? opts.items : []);
  container.replaceChildren();

  const mixLabel = h('label', null, 'In-ear mix');
  const select = h('select');
  for (const r of m.returns) { const op = h('option', null, r.name); op.value = r.name; select.appendChild(op); }
  if (!m.returns.length) { const op = h('option', null, 'No +RETURN tracks'); op.value = ''; select.appendChild(op); }
  select.value = opts.mix && m.returns.some((r) => r.name === opts.mix) ? opts.mix : (m.returns[0]?.name || '');
  mixLabel.appendChild(select);
  container.appendChild(mixLabel);

  const save = () => {
    const items = [];
    container.querySelectorAll('input[data-item]').forEach((cb) => { if (cb.checked) items.push(cb.dataset.item); });
    apply({ mix: select.value, items });
  };
  select.addEventListener('change', save);

  const group = (title, hint, rows) => {
    const box = h('div', 'cv-pick');
    box.appendChild(h('div', 'cv-pick-title', title));
    if (hint) box.appendChild(h('div', 'cv-hint', hint));
    for (const [item, text] of rows) {
      const label = h('label', 'inline');
      const cb = h('input');
      cb.type = 'checkbox';
      cb.dataset.item = item;
      cb.checked = chosen.has(item);
      cb.addEventListener('change', save);
      label.append(cb, document.createTextNode(text));
      box.appendChild(label);
    }
    container.appendChild(box);
  };
  group('Tracks', 'None ticked = every track', m.tracks.map((t) => [`send:${t.name}`, t.name]));
  if (m.controls.length) {
    group('Performer controls', 'Devices named +CONTROL in Live',
      m.controls.flatMap((c) => c.params.map((p) => [`param:${paramName(c, p)}`, `${c.track} · ${c.device} · ${p.name}`])));
  } else {
    container.appendChild(h('p', 'cv-hint', 'Tip: name a device “… +CONTROL” in Live (e.g. a Utility on the click) to control it here.'));
  }
}

WIDGETS.mixer = {
  name: 'Mixer', group: 'Mixer', desc: 'In-ear sends and +CONTROL device controls — pick the mix and which tracks', size: [8, 5],
  defaults: { label: '', showLabel: true, color: '', mix: '', items: [], layout: 'auto' },
  fields: [F.label, F.showLabel,
    { key: 'layout', type: 'select', label: 'Faders', choices: [['auto', 'Automatic'], ['console', 'Vertical (console)'], ['rows', 'Horizontal (rows)']] },
    { key: 'mixer', type: 'custom', render: mixerPicker }],
  create(body, w) {
    const root = h('div', 'cv-mixer');
    body.appendChild(root);
    let resolved = { returnIndex: null };
    const inst = window.LCMixer.create(root, {
      layout: w.options.layout || 'auto', compact: true, locked: !canAct(),
      empty: 'Nothing to show — tap Edit, then this widget, to pick tracks',
      onOpen: (key) => { if (!editing) window.LCControls?.openChannel(key, { returnIndex: resolved.returnIndex, locked: () => !canAct() }); },
    });
    let wasConnected = null, locked = null;
    const start = async (force = false) => {
      try {
        const m = await window.LCMixer.load(force);
        resolved = resolveMixerChoice(m, w.options);
        inst.set(resolved);
      } catch { inst.reload(); }
    };
    return {
      update() {
        { const c = !!(state.connected && wsOpen); if (c !== wasConnected) { const back = wasConnected === false; wasConnected = c; if (c) start(back); } } // reload after a dropout
        const l = !canAct();
        if (l !== locked) { locked = l; inst.setLocked(l); }
      },
      destroy() { inst.destroy(); },
    };
  },
};

/* Plugin controls widget: one +CONTROL device (or chosen parameters of it)
 * as knobs / switches. Saved by "track/device" name and parameter names. */
const deviceName = (c) => `${c.track}/${c.device}`;

async function pluginPicker(container, widget, apply) {
  container.replaceChildren(h('p', 'cv-hint', 'Loading plugin controls from Live…'));
  let m;
  try { m = await window.LCMixer.load(); }
  catch (e) { container.replaceChildren(h('p', 'cv-hint', `Unavailable: ${e.message}`)); return; }
  container.replaceChildren();
  if (!m.controls.length) {
    container.appendChild(h('p', 'cv-hint', 'No plugin controls yet. In Live, rename a device to include “+CONTROL” (e.g. “Utility +CONTROL”), then reload the setlist.'));
    return;
  }
  const opts = withDefaults(widget);
  const devLabel = h('label', null, 'Plugin');
  const select = h('select');
  for (const c of m.controls) { const op = h('option', null, `${c.track} · ${c.device}`); op.value = deviceName(c); select.appendChild(op); }
  select.value = m.controls.some((c) => deviceName(c) === opts.device) ? opts.device : deviceName(m.controls[0]);
  devLabel.appendChild(select);
  container.appendChild(devLabel);
  const box = h('div', 'cv-pick');
  container.appendChild(box);
  const chosen = new Set(Array.isArray(opts.params) ? opts.params : []);
  const save = () => {
    const params = [...box.querySelectorAll('input[data-p]')].filter((cb) => cb.checked).map((cb) => cb.dataset.p);
    apply({ device: select.value, params });
  };
  const fill = () => {
    const c = m.controls.find((x) => deviceName(x) === select.value);
    box.replaceChildren(h('div', 'cv-pick-title', 'Controls'), h('div', 'cv-hint', 'None ticked = the whole plugin. Tick one for a single big control.'));
    for (const p of c?.params || []) {
      const label = h('label', 'inline');
      const cb = h('input');
      cb.type = 'checkbox';
      cb.dataset.p = p.name;
      cb.checked = chosen.has(p.name);
      cb.addEventListener('change', save);
      label.append(cb, document.createTextNode(`${p.name}  (${window.LCControls.kindOf(p)})`));
      box.appendChild(label);
    }
  };
  select.addEventListener('change', () => { chosen.clear(); fill(); save(); });
  fill();
}

WIDGETS.plugin = {
  name: 'Plugin controls', group: 'Mixer', desc: 'Knobs and switches for a +CONTROL device in Live (e.g. a Utility on the click)', size: [4, 4],
  defaults: { label: '', showLabel: false, color: '', device: '', params: [] },
  fields: [F.label, F.showLabel, { key: 'plugin', type: 'custom', render: pluginPicker }],
  create(body, w) {
    const root = h('div', 'cv-plugin');
    body.appendChild(root);
    let parts = [], wasConnected = null, locked = null;
    const clear = () => { parts.forEach((p) => p.destroy()); parts = []; root.replaceChildren(); };
    const opts = { locked: () => !canAct() };
    const start = async (force = false) => {
      clear();
      let m;
      try { m = await window.LCMixer.load(force); }
      catch (e) { root.appendChild(h('div', 'cv-plugin-empty', e.message)); return; }
      const c = m.controls.find((x) => deviceName(x) === w.options.device) || (!w.options.device && m.controls[0]);
      if (!c) { root.appendChild(h('div', 'cv-plugin-empty', w.options.device ? `“${w.options.device}” not found — is it still named +CONTROL?` : 'Tap Edit, then this widget, to pick a plugin')); return; }
      const wanted = Array.isArray(w.options.params) ? w.options.params : [];
      if (wanted.length && wanted.length <= 3) {
        // A few chosen controls: big, filling the widget.
        root.classList.add('is-big');
        for (const name of wanted) {
          const p = c.params.find((x) => x.name === name);
          if (!p) continue;
          const ctl = window.LCControls.paramControl(c, p, opts);
          parts.push(ctl);
          const cell = h('div', `cv-plugin-cell kind-${ctl.kind}`);
          cell.appendChild(ctl.el);
          root.appendChild(cell);
        }
        const color = window.LCMixer.liveColor(c.color);
        if (color) root.style.setProperty('--tc', color);
      } else {
        root.classList.remove('is-big');
        const card = window.LCControls.deviceCard(c, { ...opts, params: wanted.length ? wanted : null });
        parts.push(card);
        root.appendChild(card.el);
      }
    };
    return {
      update() {
        { const c = !!(state.connected && wsOpen); if (c !== wasConnected) { const back = wasConnected === false; wasConnected = c; if (c) start(back); } } // reload after a dropout
        const l = !canAct();
        if (l !== locked) { locked = l; root.classList.toggle('locked', l); }
      },
      destroy() { clear(); },
    };
  },
};

/* Comms widgets (comms.js provides window.LCComms) */
const comms = window.LCComms;
if (comms) {
  const presetChoices = [['', 'Custom text (below)'], ...comms.presets.map((p) => [p.key, `${p.group}: ${p.label}`])];
  const presetOf = (w) => comms.presets.find((p) => p.key === w.options.preset);
  Object.assign(WIDGETS, {
    'comms-open': button({
      name: 'Comms', group: 'Comms', desc: 'Opens the Comms panel (quick messages)', icon: 'comms', label: 'Comms',
      action: () => comms.open(),
    }),
    'comms-quick': button({
      name: 'Quick message', group: 'Comms', desc: 'One tap sends a chosen message, e.g. “More vocals in my ears”', size: [3, 2],
      icon: (c, w) => presetOf(w)?.urgent ? 'alert' : 'comms',
      label: (c, w) => presetOf(w)?.label || w.options.message || 'Message',
      isOn: () => false,
      defaults: { preset: 'monitors:Can’t hear myself', message: '', to: '' },
      fields: [
        { key: 'preset', type: 'select', label: 'Message', choices: presetChoices },
        { key: 'message', type: 'text', label: 'Custom text (when Message is “Custom text”)' },
        { key: 'to', type: 'text', label: 'Send to (blank = Everyone)' },
      ],
      action: async (c, w) => {
        const p = presetOf(w);
        const text = p ? p.text : String(w.options.message || '').trim();
        if (!text) { showToast('Set a message for this button first', 'info'); return; }
        if (p?.urgent) {
          const ok = await dialog({ title: `Send “${p.label}”?`, message: 'This is an urgent message: it alerts every screen.', okLabel: 'Send' });
          if (!ok) return;
        }
        comms.send(text, { category: p ? p.category : 'text', urgent: !!p?.urgent, to: String(w.options.to || '').trim() });
      },
    }),
    'comms-feed': {
      name: 'Comms messages', group: 'Comms', desc: 'The latest Comms messages — for crew displays', size: [4, 4],
      defaults: { label: '', showLabel: true, color: '', count: '4', fontSize: '22' },
      fields: [F.label, F.showLabel, F.color,
        { key: 'count', type: 'select', label: 'Messages shown', choices: [['1', 'Latest only'], ['3', '3'], ['4', '4'], ['6', '6'], ['10', '10']] },
        { key: 'fontSize', type: 'select', label: 'Text size', choices: [['16', 'Small'], ['22', 'Medium'], ['30', 'Large'], ['42', 'Huge']] }],
      create(body, w) {
        const list = h('div', 'cv-comms-feed');
        list.style.fontSize = (Number(w.options.fontSize) || 22) + 'px';
        body.appendChild(list);
        let last = null;
        const ago = (ts) => {
          const m = Math.floor((Date.now() - ts) / 60000);
          return m < 1 ? 'now' : m < 60 ? `${m}m` : new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        };
        return {
          update() {
            const shown = comms.visibleMessages().slice(-(Number(w.options.count) || 4)).reverse();
            const key = shown.map((m) => `${m.id}:${m.acks.length}:${ago(m.ts)}`).join('|');
            if (key === last) return;
            last = key;
            if (!shown.length) { list.replaceChildren(h('div', 'cv-comms-empty', 'No messages')); return; }
            list.replaceChildren(...shown.map((m) => {
              const row = h('div', `cv-comms-msg cm-c-${comms.categoryColor(m.category)}${m.urgent && !m.acks.length ? ' urgent' : ''}`);
              row.append(h('div', 'cv-comms-text', m.text),
                h('div', 'cv-comms-meta', `${m.from} → ${m.to || 'Everyone'} · ${ago(m.ts)}${m.acks.length ? ` · ✓ ${m.acks.map((a) => a.name).join(', ')}` : ''}`));
              return row;
            }));
          },
        };
      },
    },
  });
}

function progressWidget(name, desc, target) {
  return {
    name, group: 'Timing', desc, size: [12, 1],
    defaults: { label: '', showLabel: false, color: '', style: 'bar', showTimes: true },
    fields: [F.label, F.showLabel, F.color,
      { key: 'style', type: 'select', label: 'Style', choices: [['bar', 'Bar'], ['fill', 'Fill the whole widget']] },
      { key: 'showTimes', type: 'check', label: 'Show elapsed / remaining' }],
    create(body, w) {
      const root = h('div', `cv-progress${w.options.style === 'fill' ? ' fill' : ''}`);
      const track = h('div', 'cv-progress-track');
      const fill = h('div', 'cv-progress-fill');
      track.appendChild(fill);
      root.appendChild(track);
      let times = null, left = null, right = null;
      if (w.options.showTimes !== false) {
        times = h('div', 'cv-progress-times');
        left = h('span'); right = h('span');
        times.append(left, right);
        root.appendChild(times);
      }
      body.appendChild(root);
      return {
        update(c) {
          const start = target === 'song' ? c.song?.time : c.section?.time;
          const end = target === 'song' ? c.songEnd : c.sectionEnd;
          const ok = start != null && end != null && end > start;
          const pct = ok ? Math.min(100, Math.max(0, ((c.seconds - start) / (end - start)) * 100)) : 0;
          fill.style.width = pct.toFixed(2) + '%';
          if (times) {
            const l = ok ? formatTime(c.seconds - start) : '--:--';
            const r = ok ? '-' + formatTime(end - c.seconds) : '--:--';
            if (left.textContent !== l) left.textContent = l;
            if (right.textContent !== r) right.textContent = r;
          }
        },
      };
    },
  };
}

/* Lyrics lookup (beats). Mirrors the /lyrics page's rules, incl. track delay. */
function lyricAt(c, trackName) {
  const tracks = lyrics.tracks || [];
  if (!tracks.length) return { line: null, upcoming: null, gap: false };
  const wanted = String(trackName || '').trim().toLowerCase();
  const track = (wanted && tracks.find((t) => t.name.toLowerCase() === wanted)) || tracks[0];
  const delay = state.isPlaying ? (track.opts.delayMs / 1000) * (c.tempo / 60) + track.opts.delayBeats : 0;
  const beat = c.beat - delay;
  if (!track._lines) track._lines = track.songs.flatMap((s) => s.items.filter((i) => i.type === 'line'));
  const lines = track._lines;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) { if (lines[i].start <= beat) idx = i; else break; }
  const line = lines[idx] || null;
  const upcoming = lines[idx + 1] || null;
  // In a long gap after a line has ended, show "• • •" instead of a stale line.
  const gap = !line || (beat > line.end + 0.25 && upcoming && upcoming.start - line.end >= 4);
  return { line, upcoming, gap: !!(gap && upcoming) };
}

/* ── Canvas data ─────────────────────────────────────────────────────────── */
let canvases = [];
let current = null;         // the canvas being shown (edited in place)
let editing = false;
let selectedWidgetId = null;
let instances = [];         // [{ widget, frame, inst }]
let saveTimer = null, saving = false, dirty = false, editVersion = 0;

const params = new URLSearchParams(location.search);
const page = $('cv-page');
try { document.documentElement.setAttribute('data-theme', localStorage.getItem('lc-theme') || 'stage'); } catch {}

function rememberCanvas(id) {
  try { localStorage.setItem('lc-canvas-id', id || ''); } catch {}
  const url = new URL(location.href);
  if (id) url.searchParams.set('id', id); else url.searchParams.delete('id');
  history.replaceState(null, '', url);
}

async function loadCanvases() {
  const res = await api('GET', '/api/canvases');
  if (!res.ok) { showMessage(res.error); return false; }
  canvases = res.canvases || [];
  return true;
}

function selectCanvas(id) {
  // Save the canvas we're leaving as it is now (flushSave always saves
  // `current`, which is about to become the other canvas).
  if (dirty && current) {
    clearTimeout(saveTimer);
    const leaving = clone(current);
    dirty = false;
    api('PUT', `/api/canvases/${encodeURIComponent(leaving.id)}`, leaving).then((res) => {
      if (res.ok) upsertLocal(res.canvas); else showToast(`Canvas not saved: ${res.error}`);
    });
  }
  const canvas = canvases.find((c) => c.id === id) || null;
  current = canvas ? clone(canvas) : null;
  selectedWidgetId = null;
  closePanel();
  rememberCanvas(current?.id);
  renderSelect();
  renderCanvas();
  if (current) $('cv-empty').classList.add('hidden');
  else openChooser(false);
}

function renderSelect() {
  const select = $('cv-select');
  select.replaceChildren(...canvases.map((c) => {
    const o = h('option', null, c.name);
    o.value = c.id;
    return o;
  }));
  const add = h('option', null, '+ New canvas…');
  add.value = '__new';
  select.appendChild(add);
  select.value = current?.id || '__new';
}

/* ── Saving (host-side, debounced) ───────────────────────────────────────── */
function setSaveStatus(text, error = false) {
  const el = $('cv-save');
  el.textContent = text;
  el.classList.toggle('err', error);
}

function markDirty() {
  if (!current) return;
  dirty = true;
  editVersion++;
  setSaveStatus('Unsaved…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 500);
}

async function flushSave() {
  clearTimeout(saveTimer);
  if (!current || !dirty) return;
  if (saving) { saveTimer = setTimeout(flushSave, 300); return; }
  saving = true;
  const version = editVersion;
  const snapshot = clone(current);
  setSaveStatus('Saving…');
  const res = await api('PUT', `/api/canvases/${encodeURIComponent(snapshot.id)}`, snapshot);
  saving = false;
  if (!res.ok) {
    setSaveStatus('Not saved — retrying', true);
    showToast(`Canvas not saved: ${res.error}`);
    saveTimer = setTimeout(flushSave, 3000);
    return;
  }
  upsertLocal(res.canvas);
  if (current?.id === res.canvas.id) current.updatedAt = res.canvas.updatedAt;
  if (version === editVersion) { dirty = false; setSaveStatus('Saved'); }
  else saveTimer = setTimeout(flushSave, 300);
}

function upsertLocal(canvas) {
  const i = canvases.findIndex((c) => c.id === canvas.id);
  if (i >= 0) canvases[i] = canvas; else canvases.push(canvas);
}

window.addEventListener('beforeunload', (e) => {
  if (dirty || saving) { flushSave(); e.preventDefault(); e.returnValue = ''; }
});

// A canvas changed on the host (another device, or our own save echoing back).
function onRemoteCanvas({ id, canvas }) {
  if (!canvas) {
    canvases = canvases.filter((c) => c.id !== id);
    if (current?.id === id) {
      showToast('This canvas was deleted on another device', 'info');
      dirty = false;
      selectCanvas(canvases[0]?.id || null);
    } else renderSelect();
    return;
  }
  const known = canvases.find((c) => c.id === id);
  if (known && known.updatedAt === canvas.updatedAt) return;
  upsertLocal(canvas);
  renderSelect();
  if (current?.id === id && !dirty && !saving && !drag && current.updatedAt !== canvas.updatedAt) {
    current = clone(canvas);
    if (selectedWidgetId && !current.widgets.some((w) => w.id === selectedWidgetId)) closePanel();
    renderCanvas();
    if (selectedWidgetId) openPanel(selectedWidgetId);
  }
}

/* ── Rendering ───────────────────────────────────────────────────────────── */
function widgetDef(type) { return WIDGETS[type] || null; }

function withDefaults(w) {
  const def = widgetDef(w.type);
  return def ? { ...def.defaults, ...w.options } : w.options;
}

function renderCanvas() {
  for (const it of instances) it.inst?.destroy?.();
  instances = [];
  const grid = $('cv-grid');
  grid.replaceChildren();
  page.classList.toggle('locked', !!current?.locked);
  if (!current) return;
  grid.style.setProperty('--cols', current.columns);
  grid.style.setProperty('--rows', current.rows);
  // Wide (tablet/desktop) canvases stack into one column on phones (CSS).
  grid.classList.toggle('cv-wide', current.columns > 6);
  document.title = `${current.name} · Canvas · LiveControl`;

  if (editing) {
    // Explicitly placed so they overlay the grid instead of auto-flowing
    // into extra rows next to the (explicitly placed) widgets.
    for (let i = 0; i < current.columns * current.rows; i++) {
      const cell = h('div', 'cv-cell');
      cell.style.gridColumn = String((i % current.columns) + 1);
      cell.style.gridRow = String(Math.floor(i / current.columns) + 1);
      grid.appendChild(cell);
    }
  }
  for (const widget of current.widgets) {
    const def = widgetDef(widget.type);
    const live = { ...widget, options: withDefaults(widget) };
    const frame = h('div', 'cv-w');
    frame.dataset.id = widget.id;
    frame.dataset.type = widget.type;
    if (def?.kind) frame.dataset.kind = def.kind;
    if (live.options.color) { frame.style.setProperty('--wc', `var(--c-${live.options.color})`); frame.dataset.colored = ''; }
    placeFrame(frame, widget);
    if (live.options.showLabel) frame.appendChild(h('div', 'cv-w-label', live.options.label || def?.name || widget.type));
    const body = h('div', 'cv-w-body');
    frame.appendChild(body);
    frame.appendChild(h('div', 'cv-type-tag', def?.name || widget.type));
    const handle = h('div', 'cv-resize');
    frame.appendChild(handle);
    if (widget.id === selectedWidgetId) frame.classList.add('selected');
    grid.appendChild(frame);
    let inst = null;
    if (def) {
      try { inst = def.create(body, live, frame); } catch (e) { console.error(e); }
    } else {
      const f = new Fitter(body);
      f.set(`Unknown widget “${widget.type}”`);
      inst = { destroy: () => f.destroy() };
    }
    instances.push({ widget, frame, inst });
    attachEditHandlers(frame, handle, widget);
  }
}

function placeFrame(frame, w) {
  frame.style.gridColumn = `${w.x + 1} / span ${w.w}`;
  frame.style.gridRow = `${w.y + 1} / span ${w.h}`;
  // Used by the phone stack: reading order, and a height from the row span.
  frame.style.order = String(w.y * 100 + w.x);
  frame.style.setProperty('--wh', String(w.h));
}

function frameLoop() {
  requestAnimationFrame(frameLoop);
  if (!instances.length) return;
  const ctx = makeContext();
  for (const it of instances) {
    try { it.inst?.update?.(ctx); } catch (e) { console.error(e); }
  }
}

/* ── Edit mode: drag / resize / select ───────────────────────────────────── */
let drag = null;

function cellSize() {
  const grid = $('cv-grid');
  const rect = grid.getBoundingClientRect();
  const gap = parseFloat(getComputedStyle(grid).columnGap) || 0;
  return {
    w: (rect.width - gap * (current.columns - 1)) / current.columns + gap,
    h: (rect.height - gap * (current.rows - 1)) / current.rows + gap,
  };
}

function attachEditHandlers(frame, handle, widget) {
  const start = (e, mode) => {
    if (!editing || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    e.stopPropagation();
    drag = { widget, frame, mode, x0: e.clientX, y0: e.clientY, orig: { ...widget }, moved: false, cell: cellSize(), pointerId: e.pointerId };
    (mode === 'resize' ? handle : frame).setPointerCapture(e.pointerId);
    frame.classList.add('dragging');
  };
  frame.addEventListener('pointerdown', (e) => start(e, 'move'));
  handle.addEventListener('pointerdown', (e) => start(e, 'resize'));
  const move = (e) => {
    if (!drag || drag.frame !== frame || e.pointerId !== drag.pointerId) return;
    const dx = Math.round((e.clientX - drag.x0) / drag.cell.w);
    const dy = Math.round((e.clientY - drag.y0) / drag.cell.h);
    if (Math.abs(e.clientX - drag.x0) > 4 || Math.abs(e.clientY - drag.y0) > 4) drag.moved = true;
    const o = drag.orig;
    if (drag.mode === 'move') {
      widget.x = Math.min(current.columns - o.w, Math.max(0, o.x + dx));
      widget.y = Math.min(current.rows - o.h, Math.max(0, o.y + dy));
    } else {
      widget.w = Math.min(current.columns - o.x, Math.max(1, o.w + dx));
      widget.h = Math.min(current.rows - o.y, Math.max(1, o.h + dy));
    }
    placeFrame(frame, widget);
  };
  const end = (e) => {
    if (!drag || drag.frame !== frame || e.pointerId !== drag.pointerId) return;
    const d = drag;
    drag = null;
    frame.classList.remove('dragging');
    const changed = ['x', 'y', 'w', 'h'].some((k) => d.orig[k] !== widget[k]);
    if (changed) markDirty();
    if (!d.moved) openPanel(widget.id);
  };
  for (const target of [frame, handle]) {
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
  }
}

function setEditing(on) {
  if (on && !current) return;
  editing = on;
  page.classList.toggle('editing', on);
  $('cv-edit').setAttribute('aria-pressed', String(on));
  $('cv-edit').querySelector('.mb-label').textContent = on ? 'Editing' : 'Edit';
  $('cv-editbar').classList.toggle('hidden', !on);
  if (on) {
    $('cv-cols').value = current.columns;
    $('cv-rows').value = current.rows;
    $('cv-locked').checked = !!current.locked;
  } else {
    closePanel();
    flushSave();
  }
  renderCanvas();
}

/* ── Settings panel ──────────────────────────────────────────────────────── */
function openPanel(widgetId) {
  const widget = current?.widgets.find((w) => w.id === widgetId);
  if (!widget) return;
  selectedWidgetId = widgetId;
  document.querySelectorAll('.cv-w.selected').forEach((el) => el.classList.remove('selected'));
  document.querySelector(`.cv-w[data-id="${CSS.escape(widgetId)}"]`)?.classList.add('selected');
  const def = widgetDef(widget.type);
  $('cv-panel-title').textContent = def?.name || widget.type;
  const body = $('cv-panel-body');
  body.replaceChildren();
  const opts = withDefaults(widget);
  for (const field of def?.fields || []) {
    if (field.type === 'custom') {
      const box = h('div', 'cv-custom-field');
      body.appendChild(box);
      field.render(box, widget, (patch) => {
        widget.options = { ...widget.options, ...patch };
        markDirty();
        renderCanvas();
      });
      continue;
    }
    const label = h('label', field.type === 'check' ? 'inline' : '');
    let input;
    if (field.type === 'check') {
      input = h('input');
      input.type = 'checkbox';
      input.checked = !!opts[field.key];
      label.append(input, document.createTextNode(field.label));
    } else {
      label.appendChild(document.createTextNode(field.label));
      if (field.type === 'select') {
        input = h('select');
        for (const [value, text] of field.choices) {
          const o = h('option', null, text);
          o.value = value;
          input.appendChild(o);
        }
        input.value = String(opts[field.key] ?? '');
      } else if (field.type === 'textarea') {
        input = h('textarea');
        input.value = opts[field.key] ?? '';
      } else {
        input = h('input');
        input.type = 'text';
        input.value = opts[field.key] ?? '';
      }
      label.appendChild(input);
    }
    const apply = () => {
      widget.options = { ...widget.options, [field.key]: field.type === 'check' ? input.checked : input.value };
      markDirty();
      renderCanvas();
    };
    input.addEventListener(field.type === 'text' || field.type === 'textarea' ? 'input' : 'change', apply);
    body.appendChild(label);
  }
  if (!def) body.appendChild(h('p', null, 'This widget type is not available in this version.'));
  // Sit below the toolbars so Done / Add stay reachable.
  $('cv-panel').style.top = `${Math.round($('cv-stage').getBoundingClientRect().top) + 8}px`;
  $('cv-panel').classList.remove('hidden');
}

function closePanel() {
  selectedWidgetId = null;
  $('cv-panel').classList.add('hidden');
  document.querySelectorAll('.cv-w.selected').forEach((el) => el.classList.remove('selected'));
}

$('cv-panel-close').addEventListener('click', closePanel);
$('cv-w-del').addEventListener('click', () => {
  if (!selectedWidgetId) return;
  current.widgets = current.widgets.filter((w) => w.id !== selectedWidgetId);
  closePanel();
  markDirty();
  renderCanvas();
});
$('cv-w-dup').addEventListener('click', () => {
  const w = current.widgets.find((x) => x.id === selectedWidgetId);
  if (!w) return;
  const copy = { ...clone(w), id: uid() };
  const spot = findSpot(w.w, w.h);
  Object.assign(copy, spot || { x: Math.min(current.columns - w.w, w.x + 1), y: Math.min(current.rows - w.h, w.y + 1) });
  current.widgets.push(copy);
  markDirty();
  renderCanvas();
  openPanel(copy.id);
});
$('cv-w-front').addEventListener('click', () => {
  const i = current.widgets.findIndex((x) => x.id === selectedWidgetId);
  if (i < 0) return;
  current.widgets.push(...current.widgets.splice(i, 1));
  markDirty();
  renderCanvas();
});

/* ── Adding widgets ──────────────────────────────────────────────────────── */
function findSpot(w, hgt) {
  const taken = (x, y) => current.widgets.some((o) => x < o.x + o.w && x + w > o.x && y < o.y + o.h && y + hgt > o.y);
  for (let y = 0; y + hgt <= current.rows; y++) {
    for (let x = 0; x + w <= current.columns; x++) if (!taken(x, y)) return { x, y };
  }
  return null;
}

function addWidget(type) {
  const def = widgetDef(type);
  let w = Math.min(current.columns, def.size[0]);
  let hh = Math.min(current.rows, def.size[1]);
  // Prefer the default size; otherwise shrink until it fits a free gap.
  let spot = findSpot(w, hh);
  if (!spot) {
    let best = 0;
    const maxW = Math.min(current.columns, w * 2), maxH = hh;
    for (let tryH = maxH; tryH >= 1; tryH--) {
      for (let tryW = maxW; tryW >= 1; tryW--) {
        if (tryW * tryH <= best) continue;
        const found = findSpot(tryW, tryH);
        if (found) { best = tryW * tryH; spot = found; w = tryW; hh = tryH; }
      }
    }
  }
  if (!spot) showToast('No free space — the widget was placed on top. Drag it where you want it, or add rows.', 'info');
  const widget = { id: uid(), type, ...(spot || { x: 0, y: 0 }), w, h: hh, options: {} };
  current.widgets.push(widget);
  markDirty();
  renderCanvas();
  openPanel(widget.id);
}

function buildPalette() {
  const list = $('cv-palette-list');
  const groups = {};
  for (const [type, def] of Object.entries(WIDGETS)) (groups[def.group] ||= []).push([type, def]);
  list.replaceChildren(...Object.entries(groups).map(([group, items]) => {
    const section = h('div', 'cv-palette-group');
    section.appendChild(h('h3', null, group));
    const grid = h('div', 'cv-palette-items');
    for (const [type, def] of items) {
      const item = h('button', 'cv-palette-item', def.name);
      item.type = 'button';
      item.appendChild(h('small', null, def.desc));
      item.addEventListener('click', () => { $('cv-palette').classList.add('hidden'); addWidget(type); });
      grid.appendChild(item);
    }
    section.appendChild(grid);
    return section;
  }));
}

/* ── Templates / creating canvases ───────────────────────────────────────── */
const W = (type, x, y, w, hh, options = {}) => ({ type, x, y, w, h: hh, options });
const TEMPLATES = [
  {
    name: 'Big transport', desc: 'Large, easy-to-hit buttons with song info — great for accessibility.',
    canvas: { columns: 12, rows: 8, widgets: [
      W('song', 0, 0, 12, 2, { showLabel: false, showNumber: true }),
      W('song-progress', 0, 2, 12, 1),
      W('prev-song', 0, 3, 3, 4), W('play', 3, 3, 3, 4), W('loop', 6, 3, 3, 4), W('next-song', 9, 3, 3, 4),
      W('position', 0, 7, 4, 1, { showLabel: false }), W('tempo', 4, 7, 4, 1, { showLabel: false }), W('metronome', 8, 7, 4, 1),
    ] },
  },
  {
    name: 'Crew display', desc: 'Read-only overview for crew: song, section, up next, time left, loop and notes.',
    canvas: { columns: 12, rows: 8, locked: true, widgets: [
      W('song', 0, 0, 8, 2, { showNumber: true }), W('clock', 8, 0, 4, 1), W('status', 8, 1, 4, 1, { showLabel: false }),
      W('section', 0, 2, 6, 2), W('next', 6, 2, 6, 2),
      W('song-progress', 0, 4, 12, 1),
      W('remaining', 0, 5, 4, 3), W('loop-indicator', 4, 5, 4, 3), W('notes', 8, 5, 4, 3),
    ] },
  },
  {
    name: 'Lyrics + click', desc: 'Huge lyrics with a flashing metronome and the current section.',
    canvas: { columns: 12, rows: 8, widgets: [
      W('lyrics', 0, 0, 12, 6), W('metronome', 0, 6, 6, 2, { style: 'flash' }), W('section', 6, 6, 6, 2),
    ] },
  },
  {
    name: 'Progress wall', desc: 'Full-screen song progress with title and countdown.',
    canvas: { columns: 12, rows: 8, widgets: [
      W('song', 0, 0, 12, 2, { showLabel: false }),
      W('song-progress', 0, 2, 12, 4, { style: 'fill' }),
      W('section', 0, 6, 6, 2), W('remaining', 6, 6, 6, 2),
    ] },
  },
  { name: 'Blank', desc: 'Start from an empty grid.', canvas: { columns: 12, rows: 8, widgets: [] } },
];

function templatePreview(tpl) {
  const box = h('div', 'cv-template-preview');
  box.style.gridTemplateColumns = `repeat(${tpl.canvas.columns}, 1fr)`;
  box.style.gridTemplateRows = `repeat(${tpl.canvas.rows}, 1fr)`;
  for (const w of tpl.canvas.widgets) {
    const s = h('span');
    s.style.gridColumn = `${w.x + 1} / span ${w.w}`;
    s.style.gridRow = `${w.y + 1} / span ${w.h}`;
    box.appendChild(s);
  }
  return box;
}

function openChooser(cancellable) {
  const empty = $('cv-empty');
  $('cv-empty-title').textContent = canvases.length ? 'New canvas' : 'Create your first canvas';
  $('cv-new-name').value = '';
  $('cv-new-cancel').classList.toggle('hidden', !cancellable);
  const list = $('cv-templates');
  list.replaceChildren(...TEMPLATES.map((tpl) => {
    const card = h('button', 'cv-template');
    card.type = 'button';
    card.append(templatePreview(tpl), h('strong', null, tpl.name), h('small', null, tpl.desc));
    card.addEventListener('click', () => createCanvas(tpl));
    return card;
  }));
  empty.classList.remove('hidden');
}

async function createCanvas(tpl, nameOverride = null) {
  const name = nameOverride || $('cv-new-name').value.trim() || (tpl.name === 'Blank' ? 'My canvas' : tpl.name);
  const body = clone({ ...tpl.canvas, name });
  body.widgets = body.widgets.map((w) => ({ ...w, id: uid() }));
  const res = await api('POST', '/api/canvases', body);
  if (!res.ok) { showToast(res.error); return; }
  upsertLocal(res.canvas);
  $('cv-empty').classList.add('hidden');
  selectCanvas(res.canvas.id);
  if (!res.canvas.widgets.length) { setEditing(true); $('cv-palette').classList.remove('hidden'); }
}

$('cv-new-cancel').addEventListener('click', () => {
  $('cv-empty').classList.add('hidden');
  renderSelect();
});

/* ── Toolbar ─────────────────────────────────────────────────────────────── */
$('cv-select').addEventListener('change', (e) => {
  if (e.target.value === '__new') { openChooser(!!current); return; }
  if (editing) setEditing(false);
  selectCanvas(e.target.value);
});

$('cv-edit').addEventListener('click', () => setEditing(!editing));
$('cv-done').addEventListener('click', () => setEditing(false));
$('cv-add').addEventListener('click', () => $('cv-palette').classList.remove('hidden'));
document.querySelectorAll('#cv-palette [data-close]').forEach((el) => el.addEventListener('click', () => $('cv-palette').classList.add('hidden')));

function resizeGrid(key, value) {
  const n = Math.min(48, Math.max(2, Math.round(Number(value)) || 0));
  if (!n || n === current[key]) return;
  current[key] = n;
  // Keep every widget inside the new grid.
  for (const w of current.widgets) {
    if (key === 'columns') { w.w = Math.min(w.w, n); w.x = Math.min(w.x, n - w.w); }
    else { w.h = Math.min(w.h, n); w.y = Math.min(w.y, n - w.h); }
  }
  markDirty();
  renderCanvas();
}
$('cv-cols').addEventListener('change', (e) => resizeGrid('columns', e.target.value));
$('cv-rows').addEventListener('change', (e) => resizeGrid('rows', e.target.value));
$('cv-locked').addEventListener('change', (e) => { current.locked = e.target.checked; markDirty(); renderCanvas(); });

// Options menu
const menu = $('cv-menu');
$('cv-menu-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  menu.classList.toggle('hidden');
  $('cv-menu-btn').setAttribute('aria-expanded', String(!menu.classList.contains('hidden')));
});
document.addEventListener('click', (e) => { if (!menu.contains(e.target)) menu.classList.add('hidden'); });
menu.addEventListener('click', async (e) => {
  const action = e.target.closest('button')?.dataset.action;
  if (!action) return;
  menu.classList.add('hidden');
  if (action === 'new') return openChooser(!!current);
  if (!current) return;
  if (action === 'rename') {
    const name = await dialog({ title: 'Rename canvas', input: current.name, okLabel: 'Rename' });
    if (name === null || !name.trim()) return;
    current.name = name.trim().slice(0, 80);
    markDirty();
    await flushSave();
    renderSelect();
    document.title = `${current.name} · Canvas · LiveControl`;
  } else if (action === 'duplicate') {
    await flushSave();
    const { id, createdAt, updatedAt, ...rest } = clone(current);
    const res = await api('POST', '/api/canvases', { ...rest, name: `${current.name} copy`.slice(0, 80) });
    if (!res.ok) return showToast(res.error);
    upsertLocal(res.canvas);
    selectCanvas(res.canvas.id);
    showToast('Canvas duplicated', 'info');
  } else if (action === 'copy-link') {
    const url = `${location.origin}/canvas?id=${encodeURIComponent(current.id)}`;
    try { await navigator.clipboard.writeText(url); showToast('Link copied — open it on any device', 'info'); }
    catch { await dialog({ title: 'Link to this canvas', input: url, okLabel: 'Done' }); }
  } else if (action === 'delete') {
    const ok = await dialog({ title: 'Delete canvas?', message: `“${current.name}” will be removed from this computer for every device.`, okLabel: 'Delete', danger: true });
    if (!ok) return;
    const id = current.id;
    dirty = false;
    clearTimeout(saveTimer);
    const res = await api('DELETE', `/api/canvases/${encodeURIComponent(id)}`);
    if (!res.ok) return showToast(res.error);
    canvases = canvases.filter((c) => c.id !== id);
    if (editing) setEditing(false);
    selectCanvas(canvases[0]?.id || null);
  }
});

// Full screen + kiosk (toolbar hidden). ?kiosk=1 starts that way, for crew screens.
function setKiosk(on) {
  page.classList.toggle('kiosk', on);
  $('cv-reveal').classList.toggle('hidden', !on);
  if (on && editing) setEditing(false);
}
$('cv-full').addEventListener('click', async () => {
  setKiosk(true);
  try { await document.documentElement.requestFullscreen?.(); } catch {}
});
$('cv-reveal').addEventListener('click', async () => {
  setKiosk(false);
  try { if (document.fullscreenElement) await document.exitFullscreen(); } catch {}
});
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && params.get('kiosk') !== '1') setKiosk(false); });

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select')) return;
  if (e.key === 'Escape') {
    if (!$('cv-palette').classList.contains('hidden')) $('cv-palette').classList.add('hidden');
    else if (selectedWidgetId) closePanel();
    else if (editing) setEditing(false);
  }
  if (editing && selectedWidgetId && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); $('cv-w-del').click(); }
});

/* ── Connection status ───────────────────────────────────────────────────── */
let messageTimer = null;
function showMessage(text) {
  const el = $('cv-message');
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}
function updateConnection() {
  const ok = wsOpen && state.connected;
  $('cv-conn').className = `conn-dot ${ok ? 'connected' : 'disconnected'}`;
  $('cv-conn').title = !wsOpen ? 'Not connected to LiveControl' : state.connected ? 'Connected to Ableton Live' : 'Waiting for Ableton Live';
  clearTimeout(messageTimer);
  if (ok) showMessage('');
  else messageTimer = setTimeout(() => showMessage(!wsOpen ? 'Connecting to LiveControl…' : 'Waiting for Ableton Live…'), 1500);
}

/* ── WebSocket ───────────────────────────────────────────────────────────── */
let reconnectDelay = 1000;
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
  ws.onopen = async () => {
    const wasClosed = !wsOpen;
    wsOpen = true;
    reconnectDelay = 1000;
    updateConnection();
    // Catch up on canvas edits made while this device was offline.
    if (wasClosed && booted && !dirty && !saving && await loadCanvases()) {
      const fresh = canvases.find((c) => c.id === current?.id);
      if (fresh && fresh.updatedAt !== current.updatedAt && !drag) {
        current = clone(fresh);
        // Same as a live remote edit: the settings panel must follow the new objects.
        if (selectedWidgetId && !current.widgets.some((w) => w.id === selectedWidgetId)) closePanel();
        renderCanvas();
        if (selectedWidgetId) openPanel(selectedWidgetId);
      }
      renderSelect();
    }
  };
  ws.onmessage = (evt) => {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    if (msg.type === 'state') {
      state = { ...state, ...msg.payload };
      stateRx = performance.now();
      updateConnection();
    } else if (msg.type === 'lyrics') {
      lyrics = msg.payload && Array.isArray(msg.payload.tracks) ? msg.payload : { tracks: [] };
    } else if (msg.type === 'canvas') {
      onRemoteCanvas(msg.payload || {});
    } else if (msg.type === 'mixer') {
      window.LCMixer?.dispatch(msg.payload);
      // Live reloaded tracks: rebuild mixer widgets so names re-resolve.
      if (msg.payload?.type === 'reset' && !drag && current?.widgets.some((w) => w.type === 'mixer' || w.type === 'plugin')) renderCanvas();
    }
  };
  ws.onclose = () => {
    wsOpen = false;
    updateConnection();
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 10000);
  };
  ws.onerror = () => ws.close();
}

// Keep the screen awake on display devices (best effort).
async function keepAwake() { try { if ('wakeLock' in navigator) await navigator.wakeLock.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });

/* ── Boot ────────────────────────────────────────────────────────────────── */
let booted = false;
(async function boot() {
  buildPalette();
  if (params.get('kiosk') === '1') setKiosk(true);
  connect();
  keepAwake();
  requestAnimationFrame(frameLoop);
  await loadCanvases();
  let stored = '';
  try { stored = localStorage.getItem('lc-canvas-id') || ''; } catch {}
  const wanted = params.get('id') || stored;
  booted = true;
  selectCanvas(canvases.some((c) => c.id === wanted) ? wanted : canvases[0]?.id || null);
})();
