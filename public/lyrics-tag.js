/**
 * lyrics-tag.js — the Lyrics tagger (/lyrics/tag).
 *
 * Paste a song's lyrics, play the song in Live, hold Space for each line.
 * Every press/release records Live's playhead in beats (not seconds), so
 * taps line up with the arrangement whatever the tempo. "Write to Ableton"
 * turns the tagged lines into clips on the chosen +LYRICS track.
 */

const $ = (id) => document.getElementById(id);
try { document.documentElement.setAttribute('data-theme', localStorage.getItem('lc-theme') || 'stage'); } catch {}

const store = {
  get(key, fallback = null) { try { const v = localStorage.getItem('lc-tag-' + key); return v === null ? fallback : v; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem('lc-tag-' + key, value); } catch {} },
  remove(key) { try { localStorage.removeItem('lc-tag-' + key); } catch {} },
};

/* ── State ───────────────────────────────────────────────────────────────── */
let state = { connected: false, isPlaying: false, tempo: 120, currentBeat: 0, setlist: [], signatureNumerator: 4, signatureDenominator: 4 };
let stateRx = performance.now();
let wsOpen = false;
let lyricTracks = [];             // [{ id, name }] from the lyrics payload

let trackId = store.get('track', '');
let songKey = store.get('song', '');
let existing = { lines: [], range: null, backup: null };   // from /api/lyrics/lines

let lines = [];                   // [{ text, start, end }] in beats
let current = 0;                  // index of the line to tag next
let holding = false;
let offsetMs = 0;
let tagging = false;
let busy = false;
let lineEls = [];                 // rendered rows, same order as `lines`
let lastPos = '', lastPlaying = -1;

/* ── Helpers ─────────────────────────────────────────────────────────────── */
function liveBeat() {
  const tempo = Number(state.tempo) > 0 ? Number(state.tempo) : 120;
  const elapsed = state.isPlaying ? Math.min((performance.now() - stateRx) / 1000, 0.5) : 0;
  return (Number(state.currentBeat) || 0) + elapsed * tempo / 60;
}
function beatsPerBar() {
  return (Number(state.signatureNumerator) || 4) * 4 / (Number(state.signatureDenominator) || 4);
}
// Ableton-style position: bar.beat.sixteenth (1-based).
function fmtPos(beat) {
  if (!Number.isFinite(beat)) return '–';
  const bpb = beatsPerBar();
  const bar = Math.floor(beat / bpb + 1e-9);
  const inBar = beat - bar * bpb;
  const b = Math.floor(inBar + 1e-9);
  const six = Math.floor((inBar - b) * 4 + 1e-9);
  return `${bar + 1}.${b + 1}.${six + 1}`;
}
function offsetBeats() {
  const tempo = Number(state.tempo) > 0 ? Number(state.tempo) : 120;
  return (offsetMs / 1000) * tempo / 60;
}
function rangeEnd() { return existing.range?.end ?? Infinity; }
function inSong(beat) {
  return existing.range && beat >= existing.range.start - 1e-6 && beat < rangeEnd() - 1e-6;
}
function songByKey(key) { return (state.setlist || []).find((s) => s.orderKey === key) || null; }
function draftKey() { return `draft:${trackId}|${songKey}`; }

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
function post(path, body) { return api(path, body || {}).catch((e) => console.error(e)); }

// On-page confirmation instead of confirm(): looks the same in the Mac app,
// browsers and tablets. Resolves true (OK / Enter) or false (Cancel / Esc /
// click outside).
let askResolve = null;
function ask(message, okLabel = 'OK') {
  if (askResolve) askResolve(false);
  $('ask-text').textContent = message;
  $('ask-ok').textContent = okLabel;
  $('ask').classList.remove('hidden');
  $('ask-ok').focus();
  return new Promise((resolve) => { askResolve = resolve; });
}
function closeAsk(result) {
  if (!askResolve) return;
  $('ask').classList.add('hidden');
  const resolve = askResolve;
  askResolve = null;
  resolve(result);
}
$('ask-ok').addEventListener('click', () => closeAsk(true));
$('ask-cancel').addEventListener('click', () => closeAsk(false));
$('ask').addEventListener('click', (e) => { if (e.target === $('ask')) closeAsk(false); });
document.addEventListener('keydown', (e) => {
  if (!askResolve) return;
  if (e.key === 'Escape') { e.preventDefault(); closeAsk(false); }
  else if (e.key === 'Enter') { e.preventDefault(); closeAsk(document.activeElement !== $('ask-cancel')); }
}, true);

/* ── WebSocket ───────────────────────────────────────────────────────────── */
let reconnectDelay = 1000;
function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
  ws.onopen = () => { wsOpen = true; reconnectDelay = 1000; updateMessage(); };
  ws.onmessage = (evt) => {
    let msg;
    try { msg = JSON.parse(evt.data); } catch { return; }
    if (msg.type === 'state') {
      const prevSongs = (state.setlist || []).map((s) => s.orderKey).join('|');
      state = { ...state, ...msg.payload };
      stateRx = performance.now();
      updateControls();
      if ((state.setlist || []).map((s) => s.orderKey).join('|') !== prevSongs) fillSongSelect();
      updateMessage();
    } else if (msg.type === 'lyrics') {
      const tracks = Array.isArray(msg.payload?.tracks) ? msg.payload.tracks : [];
      lyricTracks = tracks.map((t) => ({ id: t.id, name: t.name }));
      fillTrackSelect();
      loadExisting(); // a write (or a reload) changed the clips
      updateMessage();
    }
  };
  ws.onclose = () => {
    window.LCNav?.setConnected(false);
    wsOpen = false;
    updateMessage();
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 10000);
  };
  ws.onerror = () => ws.close();
}

/* ── Setup ───────────────────────────────────────────────────────────────── */
function fillTrackSelect() {
  const sel = $('track-select');
  sel.replaceChildren(...lyricTracks.map((t) => new Option(t.name, t.id)));
  if (!lyricTracks.some((t) => t.id === trackId)) {
    // Ids include the track's position; if tracks were added/removed, find
    // the same track by name. While tagging, never silently switch to
    // another track — Write is blocked (see updateWrite) until it's back.
    const name = trackId.replace(/^\d+:/, '');
    const same = lyricTracks.find((t) => t.name === name);
    if (same) trackId = same.id;
    else if (!tagging) trackId = lyricTracks[0]?.id || '';
  }
  sel.value = trackId;
}

function fillSongSelect() {
  const sel = $('song-select');
  const songs = (state.setlist || []).filter((s) => !s.nosong);
  sel.replaceChildren(...songs.map((s) => new Option(s.name, s.orderKey)));
  if (!songs.some((s) => s.orderKey === songKey) && !tagging) {
    // Default to the song the playhead is in (never switch mid-tagging).
    songKey = (state.setlist[state.activeSongIndex] || songs[0])?.orderKey || '';
  }
  sel.value = songKey;
  loadExisting();
}

let existingSeq = 0;
async function loadExisting() {
  const seq = ++existingSeq;
  if (!trackId || !songKey) { existing = { lines: [], range: null, backup: null }; updateSetup(); return; }
  try {
    const data = await api(`/api/lyrics/lines?track=${encodeURIComponent(trackId)}&song=${encodeURIComponent(songKey)}`);
    if (seq !== existingSeq) return;
    existing = { lines: data.lines || [], range: data.range || null, backup: data.backup || null };
  } catch {
    if (seq !== existingSeq) return;
    existing = { lines: [], range: null, backup: null };
  }
  updateSetup({ restoreDraft: true });
  if (tagging) { renderLines(); updateWrite(); }
}

// restoreDraft: after picking a track/song, bring back unfinished work for it.
function updateSetup({ restoreDraft = false } = {}) {
  const loadBtn = $('load-existing');
  loadBtn.hidden = !existing.lines.length;
  loadBtn.querySelector('span').textContent = `Use the ${existing.lines.length} line${existing.lines.length === 1 ? '' : 's'} already in Ableton`;
  const input = $('lyrics-input');
  const draft = store.get(draftKey());
  if (restoreDraft && !tagging && !input.value.trim() && draft) {
    try { input.value = JSON.parse(draft).text || ''; } catch {}
  }
  $('start-btn').disabled = !(trackId && songKey && existing.range && input.value.trim());
}

$('track-select').addEventListener('change', (e) => { trackId = e.target.value; store.set('track', trackId); $('lyrics-input').value = ''; loadExisting(); });
$('song-select').addEventListener('change', (e) => { songKey = e.target.value; store.set('song', songKey); $('lyrics-input').value = ''; loadExisting(); });
$('lyrics-input').addEventListener('input', () => { updateSetup(); saveDraft(); });

$('load-existing').addEventListener('click', async () => {
  const input = $('lyrics-input');
  if (input.value.trim() && !(await ask('Replace the text in the box with the lines already in Ableton?', 'Replace'))) return;
  input.value = existing.lines.map((l) => l.text).join('\n');
  // Keep their timings too, so re-tagging only some lines is possible.
  store.set(draftKey(), JSON.stringify({ text: input.value, lines: existing.lines, offsetMs: 0 }));
  updateSetup();
});

$('start-btn').addEventListener('click', () => {
  const texts = $('lyrics-input').value.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!texts.length) return;
  // Reuse timings from the saved draft for lines whose text didn't change.
  let saved = [];
  try {
    const draft = JSON.parse(store.get(draftKey(), '{}'));
    saved = Array.isArray(draft.lines) ? draft.lines : [];
    offsetMs = Number(draft.offsetMs) || 0;
  } catch {}
  lines = texts.map((text, i) => {
    const old = saved[i];
    return old && old.text === text && Number.isFinite(old.start)
      ? { text, start: old.start, end: Number.isFinite(old.end) ? old.end : null }
      : { text, start: null, end: null };
  });
  current = lines.findIndex((l) => l.start == null);
  if (current < 0) current = lines.length;
  tagging = true;
  $('setup').classList.add('hidden');
  $('tagger').classList.remove('hidden');
  $('tag-song-name').textContent = `· ${songByKey(songKey)?.name || ''}`;
  $('write-status').classList.add('hidden');
  saveDraft();
  renderAll();
});

$('edit-btn').addEventListener('click', () => {
  if (holding) return;
  tagging = false;
  $('tagger').classList.add('hidden');
  $('setup').classList.remove('hidden');
  updateSetup();
});

function saveDraft() {
  if (!trackId || !songKey) return;
  const text = tagging ? lines.map((l) => l.text).join('\n') : $('lyrics-input').value;
  if (!text.trim()) { store.remove(draftKey()); return; }
  let keep = lines;
  if (!tagging) { try { keep = JSON.parse(store.get(draftKey(), '{}')).lines || []; } catch { keep = []; } }
  store.set(draftKey(), JSON.stringify({ text, lines: keep, offsetMs }));
}

/* ── Tagging ─────────────────────────────────────────────────────────────── */
function flash(text) {
  const el = $('prompt-current');
  el.textContent = text;
  el.classList.add('warn');
  clearTimeout(flash.t);
  flash.t = setTimeout(() => { el.classList.remove('warn'); renderPrompt(); }, 1600);
}

function startLine() {
  if (current >= lines.length) return;
  if (!state.connected) return flash('Ableton Live isn’t connected');
  if (!state.isPlaying) return flash('Press Play first, then hold for each line');
  holding = true;
  lines[current].start = liveBeat();
  lines[current].end = null;
  $('rec').classList.add('live');
  $('hold-btn').classList.add('live');
  renderAll();
}

function endLine() {
  if (!holding) return;
  holding = false;
  $('rec').classList.remove('live');
  $('hold-btn').classList.remove('live');
  const line = lines[current];
  if (!line || line.start == null) return;
  line.end = Math.max(liveBeat(), line.start + 1 / 16);
  current = nextUntagged(current + 1);
  saveDraft();
  renderAll();
}

// After redoing one line in the middle, carry on with the next untagged one.
function nextUntagged(from) {
  for (let i = from; i < lines.length; i++) if (lines[i].start == null) return i;
  for (let i = 0; i < from; i++) if (lines[i].start == null) return i;
  return lines.length;
}

const isTyping = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || !tagging || isTyping(e.target) || askResolve) return;
  e.preventDefault();               // no page scroll, no "click" on a focused button
  if (e.repeat || holding) return;
  startLine();
});
document.addEventListener('keyup', (e) => {
  if (e.code !== 'Space' || !tagging || isTyping(e.target) || (askResolve && !holding)) return;
  e.preventDefault();
  endLine();
});
// Letting go outside the window (or switching apps) mustn't leave a line open.
window.addEventListener('blur', endLine);

const hold = $('hold-btn');
hold.addEventListener('pointerdown', (e) => { e.preventDefault(); hold.setPointerCapture?.(e.pointerId); startLine(); });
hold.addEventListener('pointerup', endLine);
hold.addEventListener('pointercancel', endLine);
hold.addEventListener('contextmenu', (e) => e.preventDefault());
hold.addEventListener('click', () => {
  if (current < lines.length) return;
  const panel = $('write-panel');
  panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
  panel.classList.remove('flash');
  void panel.offsetWidth; // restart the highlight animation
  panel.classList.add('flash');
});
hold.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });

$('undo-btn').addEventListener('click', () => {
  if (holding) return;
  // Clears the last tagged line above the cursor.
  let i = Math.min(current, lines.length) - 1;
  while (i >= 0 && lines[i].start == null) i--;
  if (i < 0) return;
  lines[i].start = null;
  lines[i].end = null;
  current = i;
  saveDraft();
  renderAll();
});

$('reset-btn').addEventListener('click', async () => {
  if (holding || !lines.some((l) => l.start != null)) return;
  if (!(await ask('Clear the timings of every line?', 'Clear timings'))) return;
  lines.forEach((l) => { l.start = null; l.end = null; });
  current = 0;
  saveDraft();
  renderAll();
});

// Click a line: redo it. The playhead goes two bars before where it
// starts (or before the previous line's end) so there's time to get ready.
$('line-list').addEventListener('click', (e) => {
  const row = e.target.closest('.tag-line');
  if (!row || holding) return;
  const i = Number(row.dataset.index);
  const line = lines[i];
  const prevEnd = lines.slice(0, i).reverse().find((l) => Number.isFinite(l.end))?.end;
  const anchor = line.start ?? prevEnd ?? existing.range?.start ?? 0;
  const target = Math.max(existing.range?.start ?? 0, anchor - 2 * beatsPerBar());
  line.start = null;
  line.end = null;
  current = i;
  saveDraft();
  renderAll();
  post('/api/jump/time', { beat: target });
});

$('to-start-btn').addEventListener('click', () => {
  const song = songByKey(songKey);
  if (song) post(`/api/jump/song/${encodeURIComponent(song.id)}`);
});

document.querySelectorAll('[data-shift]').forEach((btn) => btn.addEventListener('click', () => {
  offsetMs = Math.max(-2000, Math.min(2000, offsetMs + Number(btn.dataset.shift)));
  saveDraft();
  renderAll();
}));
$('offset-reset').addEventListener('click', () => { offsetMs = 0; saveDraft(); renderAll(); });

/* ── Write ───────────────────────────────────────────────────────────────── */
function linesToWrite() {
  const shift = offsetBeats();
  return lines.filter((l) => l.start != null).map((l) => ({
    text: l.text, start: l.start + shift, end: Number.isFinite(l.end) ? l.end + shift : null,
  }));
}

function status(text, kind) {
  const el = $('write-status');
  el.textContent = text;
  el.className = `tag-status ${kind || ''}`;
}

$('write-btn').addEventListener('click', async () => {
  if (busy || holding) return;
  const out = linesToWrite();
  const trackName = lyricTracks.find((t) => t.id === trackId)?.name || 'the lyrics track';
  const songName = songByKey(songKey)?.name || 'this song';
  const untagged = lines.length - out.length;
  const msg = `Write ${out.length} line${out.length === 1 ? '' : 's'} to “${trackName}” in “${songName}”?`
    + (existing.lines.length ? `\n\nThis replaces the ${existing.lines.length} lyric clip${existing.lines.length === 1 ? '' : 's'} already in that song. You can restore them afterwards.` : '')
    + (untagged ? `\n\n${untagged} untagged line${untagged === 1 ? ' is' : 's are'} left out.` : '');
  if (!(await ask(msg, 'Write to Ableton'))) return;
  busy = true;
  updateWrite();
  status('Writing to Ableton…');
  try {
    const { result, backup } = await api('/api/lyrics/write', { track: trackId, song: songKey, lines: out });
    existing.backup = backup;
    status(`Wrote ${result.written} line${result.written === 1 ? '' : 's'} to “${trackName}” in “${result.songName}”`
      + (result.replaced ? ` (replaced ${result.replaced})` : '') + '.', 'ok');
  } catch (e) {
    status(e.message, 'error');
  } finally {
    busy = false;
    updateWrite();
  }
});

$('restore-btn').addEventListener('click', async () => {
  if (busy || holding || !existing.backup) return;
  const b = existing.backup;
  if (!(await ask(`Put back the ${b.clipCount} lyric clip${b.clipCount === 1 ? '' : 's'} that were in “${b.songName}” before the last write?`, 'Restore'))) return;
  busy = true;
  updateWrite();
  status('Restoring…');
  try {
    const { result, backup } = await api('/api/lyrics/restore', {});
    existing.backup = backup;
    status(`Restored ${result.written} line${result.written === 1 ? '' : 's'} in “${result.songName}”. Press Restore again to undo this.`, 'ok');
  } catch (e) {
    status(e.message, 'error');
  } finally {
    busy = false;
    updateWrite();
  }
});

/* ── Rendering ───────────────────────────────────────────────────────────── */
function renderAll() {
  renderPrompt();
  renderLines();
  updateWrite();
}

function renderPrompt() {
  const total = lines.length;
  $('counter').textContent = `${lines.filter((l) => l.start != null && l.end != null).length} / ${total}`;
  const cur = $('prompt-current');
  if (cur.classList.contains('warn')) return;
  if (current >= total) {
    $('prompt-prev').textContent = '';
    cur.textContent = 'All lines tagged!';
    cur.className = 'tag-prompt-current done';
    $('prompt-next').textContent = '';
    // The hold button becomes a shortcut to the Write section further down.
    $('hold-btn').textContent = 'Go to Write to Ableton ↓';
    $('hold-btn').classList.add('go-write');
    return;
  }
  $('hold-btn').textContent = 'Hold for the line';
  $('hold-btn').classList.remove('go-write');
  $('prompt-prev').textContent = lines[current - 1]?.text || '';
  cur.textContent = lines[current].text;
  cur.className = `tag-prompt-current${holding ? ' live' : ''}`;
  $('prompt-next').textContent = lines[current + 1]?.text || '';
}

function renderLines() {
  const list = $('line-list');
  const shift = offsetBeats();
  lineEls = lines.map((line, i) => {
    const row = document.createElement('div');
    const done = line.start != null && line.end != null;
    const outside = line.start != null && !inSong(line.start + shift);
    row.className = `tag-line${done ? ' done' : ''}${i === current ? ' current' : ''}${outside ? ' outside' : ''}`;
    row.dataset.index = String(i);
    row.title = 'Click to redo this line';
    const idx = Object.assign(document.createElement('span'), { className: 'tag-line-idx', textContent: String(i + 1).padStart(2, '0') });
    const txt = Object.assign(document.createElement('span'), { className: 'tag-line-text', textContent: line.text });
    const tc = Object.assign(document.createElement('span'), { className: 'tag-line-tc' });
    tc.textContent = outside ? 'outside song'
      : done ? `${fmtPos(line.start + shift)} → ${fmtPos(line.end + shift)}`
      : line.start != null ? `${fmtPos(line.start + shift)} → …` : '—';
    row.append(idx, txt, tc);
    return row;
  });
  list.replaceChildren(...lineEls);
  lastPlaying = -1; // fresh rows: let frame() re-apply the highlight
  const tagged = lines.filter((l) => l.start != null && l.end != null).length;
  $('progress').textContent = `${tagged} of ${lines.length} lines tagged`;
  lineEls[current]?.scrollIntoView({ block: 'nearest' });
}

function updateWrite() {
  const out = linesToWrite();
  const outside = out.some((l) => !inSong(l.start));
  const btn = $('write-btn');
  const targetGone = !lyricTracks.some((t) => t.id === trackId) || !songByKey(songKey);
  btn.disabled = busy || !out.length || outside || !state.connected || targetGone;
  // Say why the button is greyed out (no hover tooltips on phones/tablets).
  const why = !state.connected ? 'Can’t write yet: Ableton Live isn’t connected.'
    : targetGone ? 'The lyrics track or song you were tagging is gone from the Live set (renamed, moved or deleted). Press “Edit lyrics” to pick it again — your timings are kept.'
    : !out.length ? 'Tag at least one line first.'
    : outside ? 'Can’t write yet: some lines (marked “outside song”) start outside this song. Click them in the list to redo them.'
    : '';
  btn.title = why;
  $('write-why').textContent = why;
  $('write-why').classList.toggle('hidden', !why || busy);
  const b = existing.backup;
  const restore = $('restore-btn');
  restore.hidden = !(b && b.trackId === trackId && b.songKey === songKey);
  restore.disabled = busy || !state.connected;
  if (b) restore.querySelector('span').textContent = `Restore previous lines (${b.clipCount})`;
  $('offset-value').textContent = `${offsetMs > 0 ? '+' : ''}${offsetMs} ms`;
  $('offset-reset').hidden = offsetMs === 0;
}

function updateControls() {
  const btn = $('play-btn');
  btn.querySelector('.i-play').classList.toggle('hidden', !!state.isPlaying);
  btn.querySelector('.i-stop').classList.toggle('hidden', !state.isPlaying);
  btn.querySelector('.mb-label').textContent = state.isPlaying ? 'Stop' : 'Play';
  window.LCNav?.setConnected(!!state.connected);
  if (tagging) updateWrite();
}
$('play-btn').addEventListener('click', () => post(state.isPlaying ? '/api/stop' : '/api/play'));

function updateMessage() {
  let text = '';
  if (!wsOpen) text = 'Connecting to LiveControl…';
  else if (!state.connected) text = 'Waiting for Ableton Live…';
  else if (!lyricTracks.length) text = 'No lyrics track found. In Live, add a MIDI track named “Vocals +LYRICS”, then press reload in LiveControl.';
  else if (!(state.setlist || []).length) text = 'No songs found. Add song locators in Live, then press reload in LiveControl.';
  const el = $('message');
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

// Live position + highlight of the line playing now (handy for checking).
function frame() {
  requestAnimationFrame(frame);
  if (!tagging) return;
  const beat = liveBeat();
  const pos = fmtPos(beat);
  if (pos !== lastPos) { $('pos').textContent = pos; lastPos = pos; }
  $('pos-warn').classList.toggle('hidden', !existing.range || inSong(beat));
  const shift = offsetBeats();
  let playing = -1;
  if (!holding) {
    lines.forEach((l, i) => { if (l.start != null && l.end != null && beat >= l.start + shift && beat < l.end + shift) playing = i; });
  }
  if (playing !== lastPlaying) {
    lineEls.forEach((el, i) => el.classList.toggle('playing', i === playing));
    lastPlaying = playing;
  }
}

updateMessage();
connect();
requestAnimationFrame(frame);
