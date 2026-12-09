/**
 * ableton.js — Manages the ableton-js connection and exposes a live state object.
 */

import { Ableton } from "ableton-js";
import { parseCuePoints, mergeMetadata, findActiveSong, findActiveSection } from "./setlist.js";
import { loadMeta, clearCache, setSetting } from "./storage.js";
import { buildLyricsPayload, parseTrackName } from "./lyrics-parser.js";
import { planLyricWrite, inRange } from "./lyrics-writer.js";

const BROADCAST_INTERVAL_MS = 100;
// Send scheduled jumps this much early to cover the UDP hop + the Remote
// Script's 10 ms socket poll, so they land on the beat instead of after it.
const JUMP_LEAD_MS = 12;
// A position change bigger than this between two ticks is a jump, not playback.
const JUMP_DETECT_BEATS = 2;
const NOTE_LOOKAHEAD_BARS = 16; // upcoming notes are announced this far ahead
const METER_INTERVAL_MS = 100;  // mixer level meters while playing (~10 per second)
const METER_IDLE_MS = 500;      // …and how often to look again while stopped

// Beats per step of Live's global launch quantization (bars scale with the
// time signature). Cue jumps in Live use this same setting.
function quantumBeats(quantization, sigNum = 4, sigDen = 4) {
  const bar = (Number(sigNum) || 4) * 4 / (Number(sigDen) || 4);
  const table = {
    q_8_bars: 8 * bar, q_4_bars: 4 * bar, q_2_bars: 2 * bar, q_bar: bar,
    q_half: 2, q_half_triplet: 4 / 3, q_quarter: 1, q_quarter_triplet: 2 / 3,
    q_eight: 0.5, q_eight_triplet: 1 / 3, q_sixtenth: 0.25, q_sixtenth_triplet: 1 / 6,
    q_thirtytwoth: 0.125, q_no_q: 0,
  };
  return table[String(quantization)] ?? bar;
}

// A request the user can fix (bad input, missing slot…): answered with 400, not 500.
function userError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

export class AbletonBridge {
  constructor(onStateChange, onLyricsChange = () => {}, onMixerChange = () => {}, onMeters = () => {}) {
    this.onStateChange = onStateChange;
    this.onLyricsChange = onLyricsChange;
    this.onMixerChange = onMixerChange;
    this.onMeters = onMeters;
    this._meterWatchers = 0;          // open mixers wanting level meters
    this._meterLoop = null;
    this._mixer = null;            // Promise<{ returns, strips, min, max }> once loaded
    this._mixerUnsubs = [];
    this.ableton = new Ableton({
      clientPortFile: "ableton-js-client.port",
      serverPortFile: "ableton-js-server.port",
      logger: {
        debug: () => {},
        info:  () => {},
        warn:  () => {},
        error: console.error,
      },
    });

    this.setlist = [];
    this.rawCuePoints = [];
    this.lyricTracks = [];
    this.lyrics = { tracks: [] };
    this.guideTracks = [];
    this._jumpGuideCueId = null;
    this.connected = false;
    this.jumpMode = "quantized";
    this.stopAfterSong = false;
    this.launchQuantization = "q_bar";

    this.state = {
      connected: false,
      isPlaying: false,
      tempo: 120,
      currentTime: 0,
      currentBeat: 0,
      signatureNumerator: 4,
      signatureDenominator: 4,
      activeSongIndex: -1,
      activeSectionIndex: -1,
      setlist: [],
      jumpMode: this.jumpMode,
      pendingJump: null,
      stopAfterSong: this.stopAfterSong,
      projectName: "",
      setlistName: "",
      loop: null,
    };

    this._lastBroadcast = 0;
    this._pendingBroadcast = null;
    this._lastStopCheck = 0;
    this._firedStops = new Set();
    this._firedSongEnds = new Set();
    this._firedPauses = new Set();
    this._lastSeenTime = 0;
    this._currentBeatTime = 0;
    this._loopBeatRange = null;
    this._loopAwaitingReturn = false;
    this._suppressedLoopCueId = null;
    this._loopJumpPending = false;
    this._beatRxAt = Date.now();      // when _currentBeatTime was last received
    this._scheduledJump = null;       // { atBeat, action } — a jump timed by us
    this._scheduledJumpTimer = null;
    this._scheduledStop = null;       // { atBeat, song } — Stop After Song
    this._scheduledStopTimer = null;
    this._connectSeq = 0;             // invalidates retries from older connections
    this._stopHandling = false;
    this._liveLoopKey = null;   // last loop range pushed to Live ("off" when disabled)
    this._liveLoopOk = false;   // true once Live's own loop brackets are confirmed
    this._liveLoopChain = Promise.resolve();
    this._loadChain = Promise.resolve(); // setlist loads run one at a time
    this._tempoMap = new Map();       // orderKey → { sec, beats } (per-song tempo)
    this._learnPrevBeat = 0;
    this._lyricsWriting = false;      // a Lyrics tagger write is in progress
    this._lyricsBackup = null;        // clips the last write replaced (for Restore)
    this._clipMode = null;            // "direct" (Live 12.2+) or "session"
  }

  async start() {
    // Attach listeners before start(): Ableton.start() waits for (and emits)
    // the initial connection before its promise resolves. Registering after
    // the await misses that first event and leaves the UI disconnected.
    this.ableton.on("connect", async () => {
      console.log("[ableton] Connected");
      this.connected = true;
      this._clipMode = null; // Live may have been relaunched as another version
      this._firedStops.clear();
      this._firedSongEnds.clear();
      this._firedPauses.clear();
      this._lastSeenTime = 0;
      await this._onConnect(++this._connectSeq);
    });

    this.ableton.on("disconnect", () => {
      console.log("[ableton] Disconnected — waiting for Live to come back");
      this.connected = false;
      this._connectSeq++;
      this._clearScheduledJump();
      this._clearScheduledStop();
      this._resetMixer();
      this.state.connected = false;
      this.state.isPlaying = false;
      this._broadcastNow();
    });

    this.ableton.on("error", (e) => {
      console.error("[ableton] Error:", e?.message || e);
    });

    // LiveControl may be launched before Ableton Live. ableton-js then waits
    // (without a timeout) until Live's AbletonJS script comes online. If the
    // client itself fails to start, retry instead of giving up for good.
    for (;;) {
      try {
        console.log("[ableton] Waiting for Ableton Live (AbletonJS control surface)…");
        await this.ableton.start();
        console.log("[ableton] Started and connected");
        return;
      } catch (e) {
        console.error("[ableton] Could not start Ableton client, retrying in 3s:", e?.message || e);
        await this.ableton.close().catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  }

  // ableton-js wipes every property listener when Live disconnects (Live
  // quit, a different set opened, a hang), so they must be re-attached on
  // every connect — otherwise position/transport updates silently stop.
  async _attachListeners() {
    const song = this.ableton.song;
    // Start from a clean slate so a retry after a half-finished attach can't
    // register a second copy of a callback (Live dedupes on its side, but the
    // JS side would call both). LiveControl is the only user of this client.
    this.ableton.eventListeners?.clear?.();
    this._resetMixer(); // its value listeners were just dropped too
    await Promise.all([
      song.addListener("is_playing", (val) => {
        this.state.isPlaying = val;
        if (!val) {
          this._saveTempoMap(); // keep what this run measured
          this._loopAwaitingReturn = false;
          this._clearScheduledJump();
          this._clearScheduledStop();
        }
        if (!val && this.pendingJump?.mode === "manual") {
          this._performPendingJump("now").catch((err) => console.error("[ableton] Manual queued jump failed:", err.message));
        }
        this._broadcastNow();
      }),
      song.addListener("tempo", (val) => {
        this.state.tempo = val;
        if (!this.state.isPlaying && this._provisionalFor) {
          clearTimeout(this._provisionalTimer);
          this._provisionalTimer = setTimeout(() => this._provisionalTempo(), 250);
        }
        this.state.setlist = this._serializeSetlist();
        this.state.currentTime = this._currentBeatTime * this._secondsPerBeat();
        this._updateActivePosition(this._currentBeatTime);
        this._broadcastNow();
      }),
      song.addListener("signature_numerator", (val) => {
        this.state.signatureNumerator = val;
        this._broadcastNow();
      }),
      song.addListener("signature_denominator", (val) => {
        this.state.signatureDenominator = val;
        this._broadcastNow();
      }),
      song.addListener("current_song_time", (val) => {
        this._learnTempo(val);
        this._currentBeatTime = val;
        this._beatRxAt = Date.now();
        this.state.currentBeat = val;
        this.state.currentTime = val * this._secondsPerBeat();
        this._updateActivePosition(val);
        this._checkAutoStop(val);
        this._throttledBroadcast();
      }),
      song.addListener("clip_trigger_quantization", (val) => {
        this.launchQuantization = String(val);
      }).catch(() => {}),
    ]);
  }

  async _onConnect(seq, attempt = 0) {
    try {
      const [tempo, isPlaying, projectName, currentTime, sigNum, sigDen] = await Promise.all([
        this.ableton.song.get("tempo"),
        this.ableton.song.get("is_playing"),
        this.ableton.song.get("name").catch(() => "Untitled"),
        this.ableton.song.get("current_song_time").catch(() => 0),
        this.ableton.song.get("signature_numerator").catch(() => 4),
        this.ableton.song.get("signature_denominator").catch(() => 4),
      ]);
      this.launchQuantization = String(await this.ableton.song.get("clip_trigger_quantization").catch(() => "q_bar"));

      // Strict: if Live is still loading the set, requests time out — retry
      // instead of carrying on with an empty setlist.
      await this._loadSetlist({ strict: true });
      if (seq !== this._connectSeq) return; // disconnected meanwhile

      this.state.connected    = true;
      this.state.tempo        = tempo;
      this.state.isPlaying    = isPlaying;
      this.state.projectName  = projectName;
      this.state.setlist      = this._serializeSetlist();
      this._currentBeatTime   = currentTime;
      this.state.currentBeat  = currentTime;
      this.state.signatureNumerator   = sigNum;
      this.state.signatureDenominator = sigDen;
      this.state.currentTime  = currentTime * this._secondsPerBeat();
      this._beatRxAt          = Date.now();
      this._lastSeenTime      = currentTime;
      this._updateActivePosition(currentTime);

      if (this._listenersSeq !== seq) {
        await this._attachListeners();
        this._listenersSeq = seq;
      }
      if (seq !== this._connectSeq) return;

      // Live may have been reopened: forget what we pushed and re-apply.
      this._liveLoopKey = null;
      this._liveLoopOk = false;
      this._applyLiveLoop(this._loopBeatRange);

      this._broadcastNow();
      console.log("[ableton] Ready");
    } catch (err) {
      // Typically Live is (re)loading a set: its script connects before the
      // set is ready. Keep trying for as long as this connection lasts.
      console.error(`[ableton] Live not ready yet (attempt ${attempt + 1}), retrying:`, err.message);
      if (seq === this._connectSeq && this.connected) {
        setTimeout(() => {
          if (seq === this._connectSeq && this.connected) this._onConnect(seq, attempt + 1);
        }, Math.min(3000, 1000 + attempt * 250));
      }
    }
  }

  // One load at a time: overlapping reloads (two devices, a lyrics write,
  // a reconnect) used to interleave and duplicate lyric/guide tracks.
  _loadSetlist(opts = {}) {
    const run = this._loadChain.catch(() => {}).then(() => this._doLoadSetlist(opts));
    this._loadChain = run;
    return run;
  }

  async _doLoadSetlist({ strict = false } = {}) {
    try {
      await clearCache();
      const [cueObjects, tracks] = await Promise.all([
        this.ableton.song.get("cue_points"),
        strict ? this.ableton.song.get("tracks") : this.ableton.song.get("tracks").catch(() => []),
      ]);
      const sectionClips = [];
      const lyricTracks = [];
      const guideTracks = [];
      const trackNames = [];
      for (const track of tracks) {
        const trackName = String(track.raw?.name || "");
        const isSections = /^sections$/i.test(trackName.trim()) || /\+SECTIONS\b/i.test(trackName);
        const isLyrics = /\+LYRICS\b/i.test(trackName);
        const isLoopGuide = /\+LOOPGUIDE\b/i.test(trackName);
        const isJumpGuide = /\+JUMPGUIDE\b/i.test(trackName);
        // Plain "+GUIDE" (spoken cues / click guide). "+LOOPGUIDE" and
        // "+JUMPGUIDE" don't contain the literal "+GUIDE", so no overlap.
        const isGuide = /\+GUIDE\b/i.test(trackName);
        if (isLoopGuide) guideTracks.push({ track, mode: "loop", lastMute: null });
        if (isJumpGuide) guideTracks.push({ track, mode: "jump", lastMute: null });
        if (isGuide) guideTracks.push({ track, mode: "guide", lastMute: null });
        // Musical tracks, offered in Comms "More / Less <track>" requests.
        if (!isSections && !isLyrics && !isLoopGuide && !isJumpGuide && !isGuide) {
          const clean = trackName.replace(/\+[A-Z]+\b/gi, "").replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();
          if (clean && !trackNames.some((n) => n.toLowerCase() === clean.toLowerCase())) trackNames.push(clean);
        }
        if (!isSections && !isLyrics) continue;
        const clips = await track.get("arrangement_clips").catch(() => []);
        if (isLyrics) {
          lyricTracks.push({
            // Keep the full track name; lyrics-parser reads its [flags].
            name: trackName,
            track, // the Live track itself, for the Lyrics tagger's writes
            clips: clips.map((clip) => clip.raw || {}).map((raw) => ({
              start: Number(raw.start_time), end: Number(raw.end_time),
              name: raw.name, color: raw.color,
            })),
          });
        }
        if (!isSections) continue;
        for (const clip of clips) {
          const raw = clip.raw || {};
          if (Number.isFinite(Number(raw.start_time))) {
            sectionClips.push({ id: raw.id, name: raw.name, time: Number(raw.start_time) });
          }
        }
      }
      const parsed = parseCuePoints(cueObjects, sectionClips);
      const meta   = await loadMeta();
      this.rawCuePoints = cueObjects;
      this.lyricTracks = lyricTracks;
      this.guideTracks = guideTracks;
      this.trackNames = trackNames;
      this.jumpMode = ["quantized", "end-of-section", "end-of-song", "dynamic", "manual"].includes(meta.settings?.jumpMode)
        ? meta.settings.jumpMode
        : this.jumpMode;
      // Stop After Song is a one-shot for the current song, so it is never
      // restored from disk (a forgotten toggle must not stop a later show).
      this.state.jumpMode = this.jumpMode;
      this.state.setlistName = typeof meta.settings?.setlistName === "string" ? meta.settings.setlistName : "";
      const saved = meta.settings?.tempoMap;
      if (saved && typeof saved === "object" && !Array.isArray(saved)) {
        for (const [k, v] of Object.entries(saved)) {
          if (Number(v?.sec) > 0 && Number(v?.beats) > 0 && !this._tempoMap.has(k)) {
            this._tempoMap.set(k, { sec: Number(v.sec), beats: Number(v.beats), ...(v.provisional ? { provisional: true } : {}) });
          }
        }
      }
      this.setlist = mergeMetadata(parsed, meta);
      this._dropStaleTargets();
      this.state.setlist = this._serializeSetlist();
      this._updateActivePosition(this._currentBeatTime);
      this._buildLyrics();
      console.log(`[ableton] Loaded ${this.setlist.length} songs`);
    } catch (err) {
      if (strict) throw err;
      // Keep showing the last good setlist (e.g. Live timed out mid-show).
      console.error("[ableton] Failed to load setlist (keeping the previous one):", err.message);
    }
  }

  // After a reload, a queued jump or loop whose song/section is gone (marker
  // renamed or deleted, or a different set opened) is dropped rather than
  // left pointing at nothing. Ids are stable, so unchanged targets survive.
  _dropStaleTargets() {
    const songOf = (id) => this.setlist.find((s) => s.id === id);
    const sectionOk = (song, id) => !id || song?.sections.some((x) => x.id === id);
    const pj = this.pendingJump;
    if (pj && !(pj.noteId ? this.setlist.some((s) => s.noteMarkers.some((n) => n.id === pj.noteId))
      : songOf(pj.songId) && sectionOk(songOf(pj.songId), pj.sectionId))) {
      this.cancelPendingJump();
    }
    const loop = this.state.loop;
    if (loop?.active && !(songOf(loop.songId) && sectionOk(songOf(loop.songId), loop.sectionId))) {
      this.clearLoop().catch((e) => console.error("[ableton] Could not clear a stale loop:", e.message));
    }
    if (this._jumpGuideCueId && !this.setlist.some((s) => s.sections.some((x) => x.id === this._jumpGuideCueId))) {
      this._jumpGuideCueId = null;
    }
  }

  _secondsPerBeat() {
    const tempo = Number(this.state.tempo);
    return Number.isFinite(tempo) && tempo > 0 ? 60 / tempo : 0.5;
  }

  // Lyrics stay in beats and travel separately from the 10 Hz state tick;
  // browsers sync them against state.currentBeat.
  _buildLyrics() {
    try {
      this.lyrics = buildLyricsPayload(this.lyricTracks, this.setlist.map((song) => ({
        id: song.id, name: song.name, time: song.time, endTime: song.endTime,
        sections: song.sections.map((s) => ({ id: s.id, name: s.name, time: s.time })),
      })));
    } catch (err) {
      console.error("[ableton] Failed to build lyrics:", err.message);
      this.lyrics = { tracks: [] };
    }
    this.onLyricsChange(this.lyrics);
  }

  _serializeSetlist() {
    const scale = this._secondsPerBeat();
    return this.setlist.map((song) => this._serializeSong(song, scale));
  }

  _serializeSong(song, scale) {
    // Positions (time, sections[].time …) use the current tempo so they stay
    // comparable with currentTime. Lengths shown in lists ("listedSec") use
    // the song's own tempo, so a 180 BPM song doesn't make every other song
    // look shorter while it plays.
    const own = this._songScale(song);
    const len = song.durationWithoutEnd ?? song.duration;
    const sectionEnd = (i) => song.sections[i + 1]?.time ?? (song.duration == null ? null : song.time + song.duration);
    return ({
      id:              song.id,
      name:            song.name,
      orderKey:        song.orderKey,
      time:            song.time * scale,
      duration:        song.duration == null ? null : song.duration * scale,
      notes:           song.notes,
      // A colour picked in LiveControl wins over a [color] in the locator.
      color:           song.color || song.locatorColor || "",
      excluded:        song.excluded,
      description:     song.description || "",
      tags:            song.tags || [],
      nosong:          !!song.nosong,
      classes:         song.classes || [],
      pause:           !!song.pause,
      listedSec:       len == null ? null : Math.round(len * own),
      tempoLearned:    !!this._tempoMap.get(song.orderKey) && !this._tempoMap.get(song.orderKey).provisional,
      sections:        song.sections.map((s, i) => ({
        id: s.id, name: s.name, time: s.time * scale, loopMode: s.loopMode, skipped: !!s.skipped,
        listedSec: sectionEnd(i) == null ? null : Math.round(Math.max(0, sectionEnd(i) - s.time) * own),
        loopCount: s.loopCount || null, pause: !!s.pause, quick: !!s.quick,
        description: s.description || "", color: s.color || "",
      })),
      stopMarkerCount: song.stopMarkers.length,
      loopMode:        song.loopMode || null,
      loopCount:       song.loopCount || null,
      // gap: the note sits after the song has ended (SONG END / STOP) and
      // before the next song — shown as its own item between the songs.
      // end: where its region ends (next marker), for duration and looping.
      noteMarkers:     song.noteMarkers.map((n) => {
        const region = this._noteRegion(song, n);
        return { id: n.id, text: n.text, time: n.time * scale, loopMode: n.loopMode || null, loopCount: n.loopCount || null,
          gap: this._isGapNote(song, n), end: Number.isFinite(region.end) ? region.end * scale : null };
      }),
      songEndTime:     song.songEndTime == null ? null : song.songEndTime * scale,
      displayDuration: song.durationWithoutEnd == null ? null : song.durationWithoutEnd * scale,
      // "[3:20]" in the song locator: the length shown and used for set
      // totals (seconds, tempo-independent). Progress still uses real time.
      durationOverride: song.durationOverrideSec ?? null,
      // Present only when a [NEXTMARKER] cue moved the real start point
      // later than the song's own cue (i.e. skips lead-in silence).
      introSkip:       song.startCue.time > song.time ? song.startCue.time * scale : null,
    });
  }

  /* ── Per-song tempo (for lengths in sets with tempo changes) ───────────── */
  // Seconds per beat for a song: measured while it plays (following Live's
  // tempo, automation included), remembered on disk. Never played yet: the
  // tempo seen when it was first reached, or else the current tempo.
  _songScale(song) {
    const t = this._tempoMap.get(song.orderKey);
    return t && t.beats > 0 ? t.sec / t.beats : this._secondsPerBeat();
  }

  _learnTempo(beat) {
    const prev = this._learnPrevBeat;
    this._learnPrevBeat = beat;
    const tempo = Number(this.state.tempo);
    if (!(tempo > 0)) return;
    const song = this.setlist[this.state.activeSongIndex];
    if (!song || !Number.isFinite(song.duration)) return;
    if (!this.state.isPlaying) {
      // Cued while stopped: Live sends the new position before the new
      // tempo, so read the tempo a moment later (see _provisionalTempo).
      if (song.orderKey !== this._provisionalFor) {
        this._provisionalFor = song.orderKey;
        clearTimeout(this._provisionalTimer);
        this._provisionalTimer = setTimeout(() => this._provisionalTempo(), 500);
      }
      return;
    }
    this._provisionalFor = null;
    const d = beat - prev;
    // Normal playback only: not a jump, inside the song.
    if (!(d > 0 && d < 4) || prev < song.time || beat > song.time + song.duration) return;
    let t = this._tempoMap.get(song.orderKey);
    // A first guess is replaced by what's measured while it plays.
    if (!t || t.provisional) { t = { sec: 0, beats: 0 }; this._tempoMap.set(song.orderKey, t); }
    t.sec += d * 60 / tempo;
    t.beats += d;
    // Recent plays count most: keep about two plays' worth.
    if (t.beats > song.duration * 2) { t.sec /= 2; t.beats /= 2; }
    this._tempoDirty = true;
    const now = Date.now();
    if (now - (this._tempoSavedAt || 0) > 15000) this._saveTempoMap(now);
  }

  // A song cued while stopped, never measured: use the tempo Live shows at
  // its start as a first guess (also called when the tempo changes while
  // stopped, which is Live applying its tempo automation at the playhead).
  _provisionalTempo() {
    if (this.state.isPlaying) return;
    const song = this.setlist[this.state.activeSongIndex];
    const tempo = Number(this.state.tempo);
    if (!song || !(tempo > 0)) return;
    const t = this._tempoMap.get(song.orderKey);
    if (t && !t.provisional) return;
    this._tempoMap.set(song.orderKey, { sec: 60 / tempo, beats: 1, provisional: true });
    this._tempoDirty = true;
    this._saveTempoMap();
    this._broadcastNow();
  }

  _saveTempoMap(now = Date.now()) {
    if (!this._tempoDirty) return;
    this._tempoDirty = false;
    this._tempoSavedAt = now;
    const out = {};
    for (const [k, v] of this._tempoMap) out[k] = { sec: Math.round(v.sec * 1000) / 1000, beats: Math.round(v.beats * 1000) / 1000, ...(v.provisional ? { provisional: true } : {}) };
    setSetting("tempoMap", out).catch((e) => console.error("[ableton] Could not save song tempos:", e.message));
  }

  _updateActivePosition(currentTime) {
    // The setlist can be reordered for a performance. Resolve playback
    // position in Ableton cue chronology, then map it to display order.
    const chronological = [...this.setlist].sort((a, b) => a.time - b.time);
    const chronologicalIndex = findActiveSong(chronological, currentTime);
    const activeSong = chronological[chronologicalIndex];
    this.state.activeSongIndex = activeSong ? this.setlist.indexOf(activeSong) : -1;
    this.state.activeSectionIndex = findActiveSection(
      activeSong, currentTime
    );
    const activeSection = activeSong?.sections?.[this.state.activeSectionIndex];
    if (this._jumpGuideCueId && activeSection?.id === this._jumpGuideCueId) this._jumpGuideCueId = null;
    this._syncCueLoop(activeSong, this.state.activeSectionIndex, currentTime);
    this._syncGuideTracks();
    this._updateNotes(chronological, chronologicalIndex, currentTime);
  }

  // Note markers ("!! … !!"):
  //   activeNote   — the latest note reached since the last song/section
  //                  marker; shown until the next marker.
  //   upcomingNote — the next note within NOTE_LOOKAHEAD_BARS (this song or
  //                  the next), so notes the playhead will jump past (e.g.
  //                  after a SONG END) are still seen in time.
  _updateNotes(chronological, index, beat) {
    const song = chronological[index];
    let active = null, upcoming = null;
    if (song) {
      const lastMarker = Math.max(song.time, ...song.sections.map((s) => s.time).filter((t) => t <= beat));
      for (const note of song.noteMarkers) if (note.time <= beat && note.time >= lastMarker) active = note;
      const sigNum = Number(this.state.signatureNumerator) || 4;
      const sigDen = Number(this.state.signatureDenominator) || 4;
      const window = NOTE_LOOKAHEAD_BARS * sigNum * (4 / sigDen);
      const ahead = [...song.noteMarkers, ...(chronological[index + 1]?.noteMarkers || [])]
        .filter((n) => n.time > beat && n.time - beat <= window)
        .sort((a, b) => a.time - b.time);
      upcoming = ahead[0] || null;
    }
    const scale = this._secondsPerBeat();
    const pack = (n) => n && { id: n.id, text: n.text, time: n.time * scale };
    this.state.activeNote = pack(active);
    this.state.upcomingNote = pack(upcoming);
  }

  // Guide-track speakers (track activators):
  //   loop on  → only +LOOPGUIDE is audible; +GUIDE and +JUMPGUIDE are off.
  //   loop off → +GUIDE on, +LOOPGUIDE off, +JUMPGUIDE only while a
  //              non-adjacent section jump is pending/in flight.
  _syncGuideTracks() {
    const looping = !!this.state.loop?.active;
    for (const guide of this.guideTracks) {
      const shouldMute = guide.mode === "loop" ? !looping
        : guide.mode === "guide" ? looping
        : looping || !this._jumpGuideCueId;
      if (guide.lastMute === shouldMute) continue;
      guide.lastMute = shouldMute;
      guide.track.set("mute", shouldMute).catch((err) => console.error("[ableton] Guide-track mute failed:", err.message));
    }
  }

  _isGapNote(song, note) {
    return Number.isFinite(song.endTime) && note.time >= song.endTime && note.time < this._nextSongTime(song);
  }

  // A note's region: from the note to the next marker of any kind.
  _noteRegion(song, note) {
    const end = Math.min(this._nextSongTime(song),
      ...song.sections.map((s) => s.time).filter((t) => t > note.time),
      ...song.noteMarkers.map((n) => n.time).filter((t) => t > note.time));
    return { start: note.time, end };
  }

  _findNote(noteId) {
    for (const song of this.setlist) {
      const note = song.noteMarkers.find((n) => n.id === noteId);
      if (note) return { song, note };
    }
    return null;
  }

  // Tap a note between songs: go there like a song (cue when stopped,
  // quantized jump while playing).
  async jumpToNote(noteId) {
    const found = this._findNote(noteId);
    if (!found) throw new Error("Note not found");
    this.pendingJump = null;
    this.state.pendingJump = null;
    await this._moveTo({ beat: found.note.time, cue: found.note.cueObject }, "quantized");
    this._broadcastNow();
  }

  // Start of the next song in Ableton chronology (display order may differ).
  _nextSongTime(song) {
    let next = Infinity;
    for (const other of this.setlist) if (other.time > song.time && other.time < next) next = other.time;
    return next;
  }

  // The marker whose region the playhead is in: a section, or the song
  // itself before its first section (or when it has none). A note marker
  // with +LOOP that has been reached starts its own region, which runs to
  // the next marker of any kind (notes without +LOOP don't split regions).
  _cueAt(song, sectionIndex, beat = this._currentBeatTime) {
    if (!song) return null;
    const section = song.sections?.[sectionIndex];
    const regionStart = section ? section.time : song.time;
    const loopNote = (song.noteMarkers || [])
      .filter((n) => n.loopMode && n.time >= regionStart && n.time <= beat)
      .sort((a, b) => a.time - b.time).pop();
    if (loopNote) {
      const { end } = this._noteRegion(song, loopNote);
      return { cue: loopNote, section: section || null, note: loopNote, start: loopNote.time, end };
    }
    if (section) {
      return { cue: section, section, start: section.time, end: song.sections[sectionIndex + 1]?.time ?? song.endTime };
    }
    return { cue: song, section: null, start: song.startCue.time, end: song.sections[0]?.time ?? song.endTime };
  }

  // +LOOP markers: loop the marker's region while the playhead is in it,
  // until someone switches the loop off (then it plays on; re-armed once the
  // playhead has left that region).
  _syncCueLoop(song, sectionIndex, beat) {
    const here = this._cueAt(song, sectionIndex, beat);
    const cueId = here?.cue.id ?? null;
    if (this._suppressedLoopCueId && this._suppressedLoopCueId !== cueId) this._suppressedLoopCueId = null;
    if (this.state.loop?.source === "manual") return;
    // "+LOOP:1" means "play once" — nothing to loop.
    if (!here?.cue.loopMode || here.cue.loopCount === 1 || cueId === this._suppressedLoopCueId) {
      // Live refused its loop brackets, so _checkAutoStop wraps the loop
      // itself — right after this, on this same tick. Don't drop the loop
      // the moment the playhead crosses its end, or that jump never happens.
      const r = this._loopBeatRange;
      if (this.state.loop?.source === "cue" && !this._liveLoopOk && r &&
          this._lastSeenTime < r.end && beat >= r.end && beat < r.end + 4) return;
      if (this.state.loop?.source === "cue") {
        this.state.loop = null;
        this._loopBeatRange = null;
        this._applyLiveLoop(null);
      }
      return;
    }
    const { start, end, section } = here;
    if (!Number.isFinite(end) || end <= start) return;
    const scale = this._secondsPerBeat();
    this._loopBeatRange = { start, end };
    this._applyLiveLoop(this._loopBeatRange);
    const prev = this.state.loop;
    this.state.loop = {
      active: true, source: "cue", mode: here.cue.loopMode,
      songId: song.id, sectionId: section?.id ?? null, noteId: here.note?.id ?? null, cueId,
      startTime: start * scale, endTime: end * scale,
      // +LOOP:N — total plays and the pass now playing (1-based).
      count: here.cue.loopCount || null,
      pass: prev?.source === "cue" && prev.cueId === cueId ? prev.pass ?? 1 : 1,
    };
  }

  // Called on every position update. A playhead that moved from the end of
  // the loop back to its start has wrapped (Live's brackets or our own
  // fallback jump). For "+LOOP:N", once the last pass begins the loop is
  // switched off so that pass plays on into the next marker.
  _countLoopPass(previousTime, currentTime) {
    const loop = this.state.loop;
    const range = this._loopBeatRange;
    // Only Live playing through the loop end counts (not a manual seek while stopped).
    if (!loop?.active || loop.source !== "cue" || !loop.count || !range || !this.state.isPlaying) return;
    const wrapped = currentTime < previousTime - 0.5 &&
      previousTime >= range.end - 2 && currentTime <= range.start + 2;
    if (!wrapped) return;
    loop.pass = (loop.pass ?? 1) + 1;
    console.log(`[ableton] Loop pass ${loop.pass}/${loop.count}`);
    if (loop.pass >= loop.count) {
      this.clearLoop().catch((err) => console.error("[ableton] Ending counted loop failed:", err.message));
    } else this._broadcastNow();
  }

  _checkAutoStop(currentTime) {
    const previousTime = this._lastSeenTime;
    // A jump (ours, Live's, a loop wrap, a click in the arrangement) must not
    // be mistaken for playback passing every marker in between — otherwise a
    // forward jump across a [STOP] would stop the show.
    const jumped = currentTime < previousTime - 0.5 || currentTime - previousTime > JUMP_DETECT_BEATS;
    // If the playhead has jumped backwards (rewind, loop, manual seek),
    // "un-fire" any stop markers ahead of the new position so they can
    // trigger again on the next pass instead of being silently skipped
    // for the rest of the session.
    if (currentTime < previousTime - 0.5) {
      for (const key of [...this._firedStops]) {
        if (parseFloat(key) >= currentTime) this._firedStops.delete(key);
      }
      for (const key of [...this._firedSongEnds]) {
        if (parseFloat(key) >= currentTime) this._firedSongEnds.delete(key);
      }
      for (const key of [...this._firedPauses]) {
        if (parseFloat(key) >= currentTime) this._firedPauses.delete(key);
      }
    }
    this._lastSeenTime = currentTime;
    this._countLoopPass(previousTime, currentTime);

    // The loop belongs to the LiveControl session, so every connected
    // performance device sees the same target and the host performs the jump.
    // (Only used when Live refused its own loop brackets.)
    const loop = this.state.loop;
    if (loop?.active && this._loopBeatRange && currentTime < this._loopBeatRange.start + 0.5) {
      this._loopAwaitingReturn = false;
    }
    if (loop?.active && this._loopBeatRange && !this._liveLoopOk && this.state.isPlaying && !this._loopJumpPending && !this._loopAwaitingReturn &&
        previousTime < this._loopBeatRange.end && currentTime >= this._loopBeatRange.end) {
      this._loopJumpPending = true;
      this._loopAwaitingReturn = true;
      const overshoot = Math.max(0, currentTime - this._loopBeatRange.end);
      this._moveTo({ beat: this._loopBeatRange.start + overshoot }, "now").catch((err) => {
        console.error("[ableton] Loop jump failed:", err.message);
        this._loopAwaitingReturn = false;
      }).finally(() => { this._loopJumpPending = false; });
      return;
    }

    if (!this.state.isPlaying) return;

    // Stop After Song: stop exactly where the current song ends (timed, not
    // detected late), whatever ends it — STOP, SONG END or the next song.
    let stopEnd = null;
    // A loop whose end is the song's end keeps looping: the stop waits until
    // the loop is switched off.
    const loopsAtEnd = (end) => this.state.loop?.active && this._loopBeatRange &&
      Math.abs(this._loopBeatRange.end - end) < 0.5;
    if (this.stopAfterSong) {
      const info = this._songEndAt(currentTime);
      if (info && loopsAtEnd(info.end)) this._clearScheduledStop();
      else if (info && info.end > currentTime) {
        stopEnd = info.end;
        this._scheduleStop(info.end, info.song);
      } else this._clearScheduledStop();
    }

    // Queued jumps (end of section / end of song / dynamic) are timed to land
    // exactly on the boundary instead of reacting after it has been crossed.
    // If Stop After Song stops at that same boundary, the stop wins and the
    // queued target is cued instead (see _stopAtSongEnd).
    if (this.pendingJump) {
      const boundary = this._pendingJumpBoundary(currentTime);
      const stopsThere = stopEnd != null && Math.abs(boundary - stopEnd) < 0.5;
      if (Number.isFinite(boundary) && boundary > currentTime && !stopsThere) {
        this._scheduleJump(boundary, (overshoot) => this._performPendingJump("at", overshoot));
      } else if (stopsThere && this._scheduledJump) this._clearScheduledJump();
    }
    // Set order ≠ arrangement order: a song that simply runs into the next
    // one in Live (no SONG END / STOP) is followed by the next song of the
    // SET instead — timed to land on the boundary. After the last song of
    // the set, playback stops there instead of playing on into songs that
    // aren't in the set.
    // A loop, Stop After Song or a queued jump takes over: also cancel a flow
    // jump armed before it (it would otherwise fire at a loop end that sits
    // on the song boundary and jump out of the loop).
    const flowAllowed = !this.pendingJump && !this.stopAfterSong && !this.state.loop?.active;
    if (!flowAllowed && this._scheduledJump?.kind === "flow") this._clearScheduledJump();
    if (flowAllowed && (!this._scheduledJump || this._scheduledJump.kind === "flow")) {
      const flow = this._setFlowAt(currentTime);
      if (flow && flow.boundary > currentTime) {
        const next = flow.next;
        this._scheduleJump(flow.boundary, next
          ? (late) => {
            console.log(`[ableton] "${flow.song.name}" ended → next in set: "${next.name}"`);
            return this._moveTo(this._songTarget(next), "at", late);
          }
          : async () => {
            console.log(`[ableton] End of the set after "${flow.song.name}" — stopping`);
            await this.ableton.song.stopPlaying();
          });
        this._scheduledJump.kind = "flow";
      } else if (this._scheduledJump?.kind === "flow") this._clearScheduledJump();
    }
    if (this._scheduledJump) this._armScheduledJump();

    if (jumped) return;
    const now = Date.now();
    if (now - this._lastStopCheck < 50) {
      // Skipped tick: keep the old reference time so a marker crossed during
      // this tick is still detected on the next one instead of being missed.
      this._lastSeenTime = previousTime;
      return;
    }
    this._lastStopCheck = now;
    // A jump we're about to perform at a marker takes precedence over it.
    const jumpingAt = (time) => this._scheduledJump && Math.abs(this._scheduledJump.atBeat - time) < 0.5;

    // Stop After Song fallback, in case the timer didn't get to fire first
    // (e.g. the toggle was switched on a moment before the song ended).
    if (this.stopAfterSong) {
      const info = this._songEndAt(previousTime);
      if (info && previousTime < info.end && currentTime >= info.end && !loopsAtEnd(info.end)) {
        this._stopAtSongEnd(info.song, "Stop after song").catch((err) => console.error("[ableton] Stop after song failed:", err.message));
        return;
      }
    }

    // [STOP] markers halt the transport.
    const stops = this.setlist
      .flatMap((song) => song.stopMarkers.map((stop) => ({ ...stop, song })))
      .sort((a, b) => a.time - b.time);
    for (const stop of stops) {
      const key = stop.time.toFixed(4);
      if (!this._firedStops.has(key) && previousTime < stop.time && currentTime >= stop.time && !jumpingAt(stop.time)) {
        this._firedStops.add(key);
        console.log(`[ableton] Stop marker at beat ${stop.time.toFixed(2)}`);
        this._stopAtSongEnd(stop.song, "Stop marker").catch((err) => console.error("[ableton] Stop-marker handling failed:", err.message));
        return;
      }
    }

    // +PAUSE markers (songs or sections): stop as playback reaches them and
    // leave the playhead there, so Play carries on from that marker. Jumping
    // straight onto one (a tap, a queued jump) doesn't count as reaching it.
    for (const p of this._pauseMarkers()) {
      const key = p.time.toFixed(4);
      if (!this._firedPauses.has(key) && previousTime < p.time && currentTime >= p.time && !jumpingAt(p.time)) {
        this._firedPauses.add(key);
        this._pauseAt(p).catch((err) => console.error("[ableton] Pause marker failed:", err.message));
        return;
      }
    }

    // SONG END markers don't pause on their own: playback carries on into the
    // next song of the setlist (display order, skipping excluded songs).
    // With Stop After Song on, the stop above handles the song end instead.
    if (this.stopAfterSong) return;
    for (const song of this.setlist) {
      for (const marker of song.songEndMarkers) {
        const key = marker.time.toFixed(4);
        if (this._firedSongEnds.has(key) || previousTime >= marker.time || currentTime < marker.time) continue;
        this._firedSongEnds.add(key);
        if (jumpingAt(marker.time)) return;
        const index = this.setlist.indexOf(song);
        const nextSong = this.setlist.slice(index + 1).find((candidate) => !candidate.excluded);
        // Note markers between this SONG END and the next song are the
        // transition into it ("!! TUNE DOWN !! +LOOP"): go there first —
        // when that next song is also the next one in the arrangement.
        const gapNote = nextSong && nextSong.time === this._nextSongTime(song)
          ? song.noteMarkers.filter((n) => n.time > marker.time && n.time < nextSong.time).sort((a, b) => a.time - b.time)[0]
          : null;
        if (gapNote) {
          console.log(`[ableton] SONG END at beat ${marker.time.toFixed(2)} → note "${gapNote.text}"`);
          this._moveTo({ beat: gapNote.time, cue: gapNote.cueObject }, "quantized")
            .catch((err) => console.error("[ableton] Song-end jump failed:", err.message));
        } else if (nextSong) {
          console.log(`[ableton] SONG END at beat ${marker.time.toFixed(2)} → "${nextSong.name}"`);
          this._moveTo(this._songTarget(nextSong), "quantized")
            .catch((err) => console.error("[ableton] Song-end jump failed:", err.message));
        } else if (!song.excluded) {
          // Last song of the set: stop here instead of playing on into
          // songs that aren't in the set (or a reordered set's earlier songs).
          console.log(`[ableton] SONG END at beat ${marker.time.toFixed(2)} — end of the set`);
          this._stopAtSongEnd(song, "End of the set")
            .catch((err) => console.error("[ableton] End-of-set stop failed:", err.message));
        }
        return;
      }
    }

  }

  // For a song that ends where the next song in the arrangement starts (no
  // SONG END / STOP of its own): if that arrangement neighbour isn't the next
  // song of the set, return { song, boundary, next } (next null = set over).
  _setFlowAt(beat) {
    const chrono = [...this.setlist].sort((a, b) => a.time - b.time);
    let i = -1;
    for (let k = 0; k < chrono.length; k++) if (chrono[k].time <= beat) i = k;
    const song = chrono[i];
    const arrNext = chrono[i + 1];
    if (!song || !arrNext || song.excluded) return null;
    if (song.songEndMarkers.length || song.stopMarkers.some((s) => s.time > song.time)) return null;
    const idx = this.setlist.indexOf(song);
    const setNext = this.setlist.slice(idx + 1).find((s) => !s.excluded) || null;
    if (setNext === arrNext) return null;
    return { song, boundary: arrNext.time, next: setNext };
  }

  // Back to the arrangement's own order (forgets the saved order).
  resetOrder() {
    this.setlist.sort((a, b) => a.time - b.time);
    this.state.setlist = this._serializeSetlist();
    this._updateActivePosition(this._currentBeatTime); // activeSongIndex is a display-order index
    this._broadcastNow();
  }

  _pauseMarkers() {
    const out = [];
    for (const song of this.setlist) {
      if (song.excluded) continue;
      if (song.pause) out.push({ time: song.time, label: song.name });
      for (const s of song.sections) if (s.pause) out.push({ time: s.time, label: `${song.name} · ${s.name}` });
    }
    return out;
  }

  async _pauseAt(marker) {
    this._clearScheduledJump();
    this._clearScheduledStop();
    await this.ableton.song.stopPlaying();
    this.state.isPlaying = false;
    console.log(`[ableton] Paused at "${marker.label}" (+PAUSE)`);
    await this._cueStopped(marker.time);
  }

  // Where the song containing `beat` ends: the earliest of its STOP markers,
  // its SONG END markers and the next song's start (Ableton chronology).
  _songEndAt(beat) {
    const chrono = [...this.setlist].sort((a, b) => a.time - b.time);
    let index = -1;
    for (let i = 0; i < chrono.length; i++) if (chrono[i].time <= beat) index = i;
    if (index < 0) return null;
    const song = chrono[index];
    const ends = [
      ...song.stopMarkers.map((m) => m.time),
      ...song.songEndMarkers.map((m) => m.time),
      chrono[index + 1]?.time,
    ].filter((t) => Number.isFinite(t) && t > song.time);
    return ends.length ? { song, end: Math.min(...ends) } : null;
  }

  _scheduleStop(atBeat, song) {
    if (!this._scheduledStop || Math.abs(this._scheduledStop.atBeat - atBeat) > 1e-6) {
      this._clearScheduledStop();
      this._scheduledStop = { atBeat, song };
    } else {
      this._scheduledStop.song = song;
    }
    // Re-armed on every tick, like scheduled jumps.
    clearTimeout(this._scheduledStopTimer);
    const ms = (atBeat - this._estimatedBeat()) * this._secondsPerBeat() * 1000 - JUMP_LEAD_MS;
    this._scheduledStopTimer = setTimeout(() => {
      const job = this._scheduledStop;
      this._scheduledStop = null;
      this._scheduledStopTimer = null;
      if (job && this.state.isPlaying && this.stopAfterSong) {
        this._stopAtSongEnd(job.song, "Stop after song").catch((err) => console.error("[ableton] Stop after song failed:", err.message));
      }
    }, Math.max(0, ms));
  }

  _clearScheduledStop() {
    clearTimeout(this._scheduledStopTimer);
    this._scheduledStopTimer = null;
    this._scheduledStop = null;
  }

  // A song ended with a stop ([STOP] marker or Stop After Song): halt the
  // transport, switch the one-shot Stop After Song off, then cue what comes
  // next — a queued jump if there is one, else the next setlist song — so
  // pressing Play (here or in Live) starts it instead of rewinding.
  async _stopAtSongEnd(song, reason) {
    if (this._stopHandling) return;
    this._stopHandling = true;
    try {
      const pending = this.pendingJump;
      this._clearScheduledJump();
      this._clearScheduledStop();
      await this.ableton.song.stopPlaying();
      console.log(`[ableton] ${reason} — stopped at the end of "${song.name}"`);
      if (this.stopAfterSong) await this.setStopAfterSong(false);

      let target = null, label = null;
      if (pending) {
        this.pendingJump = null;
        this.state.pendingJump = null;
        const resolved = this._resolvePending(pending);
        if (resolved) ({ target, label } = resolved);
      }
      if (!target) {
        // Next song in setlist (display) order, skipping excluded songs.
        const index = this.setlist.indexOf(song);
        const nextSong = this.setlist.slice(index + 1).find((candidate) => !candidate.excluded);
        if (nextSong) { target = this._songTarget(nextSong); label = nextSong.name; }
      }
      if (target) {
        await this._cueStopped(target.beat);
        console.log(`[ableton] Cued "${label}"`);
      } else this._broadcastNow();
    } finally {
      this._stopHandling = false;
    }
  }

  _resolvePending(pending) {
    const song = this.setlist.find((item) => item.id === pending.songId);
    const section = pending.sectionId ? song?.sections.find((item) => item.id === pending.sectionId) : null;
    if (!song || (pending.sectionId && !section)) return null;
    return {
      song, section,
      target: section ? this._sectionTarget(section) : this._songTarget(song),
      label: section ? `${song.name} · ${section.name}` : song.name,
    };
  }

  _throttledBroadcast() {
    const now = Date.now();
    if (now - this._lastBroadcast >= BROADCAST_INTERVAL_MS) {
      this._lastBroadcast = now;
      this.onStateChange({ ...this.state });
    } else if (!this._pendingBroadcast) {
      const delay = BROADCAST_INTERVAL_MS - (now - this._lastBroadcast);
      this._pendingBroadcast = setTimeout(() => {
        this._pendingBroadcast = null;
        this._lastBroadcast = Date.now();
        this.onStateChange({ ...this.state });
      }, delay);
    }
  }

  _broadcastNow() {
    this.state.currentBeat = this._currentBeatTime;
    this.state.currentTime = this._currentBeatTime * this._secondsPerBeat();
    this.state.setlist = this._serializeSetlist();
    this.onStateChange({ ...this.state });
  }

  /* ── Transport ───────────────────────────────────────────────────────────── */
  // Play resumes from wherever the playhead is now — where it was stopped, or
  // wherever LiveControl cued it while stopped (a song/section tap, a [STOP]
  // marker parking on the next song). Live's own Play goes back to its start
  // marker and Continue to the last stop point; both ignore a playhead moved
  // while stopped. So point the start marker at the playhead, then Play.
  async play() {
    const song = this.ableton.song;
    const [playing, pos] = await Promise.all([
      song.get("is_playing").catch(() => this.state.isPlaying),
      song.get("current_song_time").catch(() => null),
    ]);
    if (playing) return;
    if (Number.isFinite(pos)) {
      await song.set("start_time", pos).catch((err) => console.error("[ableton] Could not set start marker:", err.message));
    }
    await song.startPlaying();
  }
  async stop()            { this._clearScheduledJump(); this._clearScheduledStop(); await this.ableton.song.stopPlaying(); }
  async continuePlaying() { await this.ableton.song.continuePlaying(); }
  async jumpToNextCue()   { await this.ableton.song.jumpToNextCue(); }
  async jumpToPrevCue()   { await this.ableton.song.jumpToPrevCue(); }
  async setTempo(bpm) {
    const val = parseFloat(bpm);
    if (!Number.isFinite(val)) throw new Error("Invalid tempo value");
    const clamped = Math.min(999, Math.max(20, val));
    await this.ableton.song.set("tempo", clamped);
  }

  /* ── Jump targets & movement ─────────────────────────────────────────────── */
  // Where "jump to this song" lands: a [NEXTMARKER] (skips lead-in silence),
  // else the first playable section when the song opens with skipped ones,
  // else the song's own cue. `cue` is null for +SECTIONS clip sections.
  _songTarget(song) {
    if (song.startCue && song.startCue.time > song.time) {
      return { beat: song.startCue.time, cue: song.startCue.cueObject };
    }
    const firstPlayable = song.sections.find((section) => !section.skipped);
    if (song.sections[0]?.skipped && firstPlayable) {
      return { beat: firstPlayable.time, cue: firstPlayable.cueObject };
    }
    return { beat: song.time, cue: song.cueObject };
  }

  _sectionTarget(section) {
    return { beat: section.time, cue: section.cueObject || null };
  }

  /**
   * Move the playhead to target ({ beat, cue }).
   *   stopped      → cue it (start marker + playhead) so Play starts there.
   *   "now"        → jump immediately (+ overshoot beats).
   *   "at"         → called by the scheduler on a boundary: jump now, keeping
   *                  the musical offset (overshoot) so it stays in time.
   *   "quantized"  → Live's global launch quantization. Locator cues use
   *                  Live's own quantized cue jump; +SECTIONS clip sections
   *                  have no cue, so LiveControl times the jump to the next
   *                  quantization boundary itself.
   */
  async _moveTo(target, how = "now", overshoot = 0) {
    this._clearScheduledJump();
    if (!Number.isFinite(target?.beat)) throw new Error("Invalid jump target");
    if (!this.state.isPlaying) return this._cueStopped(target.beat);
    if (how === "quantized") {
      if (target.cue?.jump) return target.cue.jump();
      const q = quantumBeats(this.launchQuantization, this.state.signatureNumerator, this.state.signatureDenominator);
      if (q > 0) {
        const beat = this._estimatedBeat();
        const atBeat = (Math.floor(beat / q + 1e-9) + 1) * q;
        this._scheduleJump(atBeat, (late) => this._moveTo(target, "at", late));
        return;
      }
    }
    await this.ableton.song.set("current_song_time", target.beat + Math.max(0, overshoot));
  }

  // While stopped, Live ignores current_song_time for playback; the start
  // marker (start_time) is what Play uses. Set both so the UI and Live agree.
  async _cueStopped(beat) {
    const song = this.ableton.song;
    await song.set("start_time", beat).catch((err) => console.error("[ableton] Could not set start marker:", err.message));
    await song.set("current_song_time", beat);
    this._currentBeatTime = beat;
    this._lastSeenTime = beat;
    this._beatRxAt = Date.now();
    this._updateActivePosition(beat);
    this._broadcastNow();
  }

  // Tap-a-lyric-line: move the playhead straight to a beat position.
  async jumpToBeat(beat) {
    const value = Number(beat);
    if (!Number.isFinite(value) || value < 0) throw new Error("Invalid beat");
    await this._moveTo({ beat: value, cue: null }, "now");
  }

  /* ── Timed jumps (scheduler) ─────────────────────────────────────────────── */
  // Beat position now, extrapolated from the last listener update.
  _estimatedBeat() {
    if (!this.state.isPlaying) return this._currentBeatTime;
    const elapsed = Math.min(1000, Date.now() - this._beatRxAt) / 1000;
    return this._currentBeatTime + elapsed / this._secondsPerBeat();
  }

  _scheduleJump(atBeat, action) {
    if (this._scheduledJump && Math.abs(this._scheduledJump.atBeat - atBeat) < 1e-6) {
      this._scheduledJump.action = action;
      return;
    }
    this._clearScheduledJump();
    this._scheduledJump = { atBeat, action };
    this._armScheduledJump();
  }

  // Re-armed on every position update so tempo changes / drift are absorbed.
  _armScheduledJump() {
    const job = this._scheduledJump;
    if (!job) return;
    clearTimeout(this._scheduledJumpTimer);
    const ms = (job.atBeat - this._estimatedBeat()) * this._secondsPerBeat() * 1000 - JUMP_LEAD_MS;
    this._scheduledJumpTimer = setTimeout(() => this._fireScheduledJump(), Math.max(0, ms));
  }

  _fireScheduledJump() {
    const job = this._scheduledJump;
    this._scheduledJump = null;
    this._scheduledJumpTimer = null;
    if (!job || !this.state.isPlaying) return;
    const leadBeats = JUMP_LEAD_MS / 1000 / this._secondsPerBeat();
    const late = Math.max(0, this._estimatedBeat() + leadBeats - job.atBeat);
    Promise.resolve()
      .then(() => job.action(late))
      .catch((err) => console.error("[ableton] Scheduled jump failed:", err.message));
  }

  _clearScheduledJump() {
    clearTimeout(this._scheduledJumpTimer);
    this._scheduledJumpTimer = null;
    this._scheduledJump = null;
  }

  // +JUMPGUIDE plays while heading to a section that isn't simply the next one.
  _setJumpGuide(song, section) {
    const currentSong = this.setlist[this.state.activeSongIndex];
    const isNextSection = currentSong?.id === song.id &&
      song.sections.indexOf(section) === this.state.activeSectionIndex + 1;
    this._jumpGuideCueId = isNextSection ? null : section.id;
    this._syncGuideTracks();
  }

  async setStopAfterSong(enabled) {
    // Session-only one-shot (not persisted): it applies to the song that is
    // playing and switches itself off once that song has stopped.
    this.stopAfterSong = !!enabled;
    this.state.stopAfterSong = this.stopAfterSong;
    if (!this.stopAfterSong) this._clearScheduledStop();
    this._broadcastNow();
  }

  async setSetlistName(name) {
    const clean = String(name ?? "").trim().slice(0, 80);
    this.state.setlistName = clean;
    await setSetting("setlistName", clean);
    this._broadcastNow();
  }

  async setJumpMode(mode) {
    const modes = new Set(["quantized", "end-of-section", "end-of-song", "dynamic", "manual"]);
    if (!modes.has(mode)) throw new Error("Unsupported jump mode");
    this.jumpMode = mode;
    this.state.jumpMode = mode;
    await setSetting("jumpMode", mode);
    this._broadcastNow();
  }

  async requestJump(type, songId, sectionId = null) {
    const song = this.setlist.find((item) => item.id === songId);
    if (!song || song.excluded) throw new Error("Song not found or excluded");
    const section = sectionId ? song.sections.find((item) => item.id === sectionId) : null;
    if (sectionId && !section) throw new Error("Section not found");
    const target = section ? this._sectionTarget(section) : this._songTarget(song);

    // Stopped: cue the target straight away in every jump mode, so pressing
    // Play starts exactly there. Nothing to queue while nothing is playing.
    if (!this.state.isPlaying) {
      this.pendingJump = null;
      this.state.pendingJump = null;
      this._jumpGuideCueId = null;
      this._syncGuideTracks();
      await this._moveTo(target, "now");
      return null;
    }

    if (this.jumpMode === "quantized") {
      if (this.pendingJump) {
        this.pendingJump = null;
        this.state.pendingJump = null;
        this._broadcastNow();
      }
      if (section) this._setJumpGuide(song, section);
      await this._moveTo(target, "quantized");
      return null;
    }

    this._clearScheduledJump();
    this.pendingJump = { type, songId, sectionId, mode: this.jumpMode };
    if (section) this._setJumpGuide(song, section);
    this.state.pendingJump = {
      ...this.pendingJump,
      songName: song.name,
      sectionName: section?.name || null,
    };
    this._broadcastNow();
    return this.state.pendingJump;
  }

  async commitPendingJump(quantized = true) {
    return this._performPendingJump(quantized ? "quantized" : "now");
  }

  cancelPendingJump() {
    this.pendingJump = null;
    this.state.pendingJump = null;
    this._clearScheduledJump();
    this._jumpGuideCueId = null;
    this._syncGuideTracks();
    this._broadcastNow();
  }

  async _performPendingJump(how, overshoot = 0) {
    const pending = this.pendingJump;
    if (!pending) return;
    this.pendingJump = null;
    this.state.pendingJump = null;
    const resolved = this._resolvePending(pending);
    if (!resolved) {
      this._broadcastNow();
      throw new Error("Queued jump target no longer exists");
    }
    if (resolved.section) this._setJumpGuide(resolved.song, resolved.section);
    this._broadcastNow();
    return this._moveTo(resolved.target, how, overshoot);
  }

  // Beat where the queued jump should happen, seen from `beat`.
  _pendingJumpBoundary(beat) {
    const pending = this.pendingJump;
    if (!pending) return null;
    const activeSong = [...this.setlist].sort((a, b) => a.time - b.time)
      .filter((song) => !song.excluded && song.time <= beat).at(-1);
    if (!activeSong) return null;
    const mode = pending.mode === "dynamic"
      ? pending.type === "section" ? "end-of-section" : "end-of-song"
      : pending.mode;
    if (mode === "end-of-section") {
      const index = findActiveSection(activeSong, beat);
      return activeSong.sections[index + 1]?.time ?? activeSong.songEndTime ?? activeSong.endTime;
    }
    if (mode === "end-of-song") return activeSong.songEndTime ?? activeSong.endTime;
    return null; // manual: waits for Stop or a commit
  }

  // Loop a note's region (e.g. the transition note between two songs).
  async setNoteLoop(noteId) {
    const found = this._findNote(noteId);
    if (!found) throw new Error("Note not found");
    const { song, note } = found;
    const { start, end } = this._noteRegion(song, note);
    if (!Number.isFinite(end) || end <= start) throw new Error("This note has no following marker to mark the loop end");
    this._loopJumpPending = false;
    this._loopAwaitingReturn = false;
    this._loopBeatRange = { start, end };
    await this._applyLiveLoop(this._loopBeatRange);
    const scale = this._secondsPerBeat();
    this._suppressedLoopCueId = null;
    this.state.loop = { active: true, source: "manual", songId: song.id, sectionId: null, noteId: note.id, startTime: start * scale, endTime: end * scale };
    this._lastSeenTime = this._currentBeatTime;
    this._syncGuideTracks();
    this._broadcastNow();
    return this.state.loop;
  }

  async setLoop(songId, sectionId = null) {
    const song = this.setlist.find((item) => item.id === songId);
    if (!song || song.excluded) throw new Error("Choose an included song or section to loop");
    const sectionIndex = sectionId ? song.sections.findIndex((item) => item.id === sectionId) : -1;
    if (sectionId && sectionIndex < 0) throw new Error("Section not found");
    const startTime = sectionIndex >= 0 ? song.sections[sectionIndex].time : song.startCue.time;
    const endTime = sectionIndex >= 0
      ? (song.sections[sectionIndex + 1]?.time ?? song.endTime)
      : (song.sections[0]?.time ?? song.endTime);
    if (!Number.isFinite(endTime) || endTime <= startTime) {
      throw new Error("This section has no following cue to mark the loop end");
    }
    this._loopJumpPending = false;
    this._loopAwaitingReturn = false;
    this._loopBeatRange = { start: startTime, end: endTime };
    await this._applyLiveLoop(this._loopBeatRange);
    const scale = this._secondsPerBeat();
    this._suppressedLoopCueId = null;
    this.state.loop = { active: true, source: "manual", songId, sectionId, startTime: startTime * scale, endTime: endTime * scale };
    this._lastSeenTime = this._currentBeatTime;
    this._syncGuideTracks(this.setlist.find((item) => item.id === songId), sectionIndex >= 0 ? song.sections[sectionIndex] : null);
    this._broadcastNow();
    return this.state.loop;
  }

  async clearLoop() {
    this._loopJumpPending = false;
    this._loopAwaitingReturn = false;
    const currentSong = this.setlist[this.state.activeSongIndex];
    const currentSection = currentSong?.sections[this.state.activeSectionIndex];
    // Switching off a loop over a +LOOP marker's region (automatic, or a
    // manual loop of that same region) must not let it re-engage at once.
    const here = this._cueAt(currentSong, this.state.activeSectionIndex);
    const loop = this.state.loop;
    if (here?.cue.loopMode && !here.note && loop?.songId === currentSong.id && (loop.sectionId ?? null) === (here.section?.id ?? null)) {
      this._suppressedLoopCueId = here.cue.id;
    }
    if (loop?.source === "cue") this._suppressedLoopCueId = loop.cueId ?? loop.sectionId;
    else if (loop?.noteId) this._suppressedLoopCueId = loop.noteId; // manual loop of a (+LOOP) note
    this.state.loop = null;
    this._loopBeatRange = null;
    this._lastSeenTime = this._currentBeatTime;
    await this._applyLiveLoop(null);
    this._syncGuideTracks(currentSong, currentSection);
    this._broadcastNow();
  }

  /**
   * Push a loop range (in beats) to Ableton's real loop brackets and switch
   * Live's loop on, or switch it off when range is null. Calls are serialised
   * so rapid toggles can't interleave, and every write is read back to
   * confirm Live accepted it. Resolves either way; _liveLoopOk says whether
   * the brackets are confirmed (otherwise the software loop-jump covers).
   */
  _applyLiveLoop(range) {
    const key = range ? `${range.start}:${range.end}` : "off";
    if (key === this._liveLoopKey) return this._liveLoopChain;
    this._liveLoopKey = key;
    this._liveLoopChain = this._liveLoopChain.then(async () => {
      const song = this.ableton.song;
      const close = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;
      try {
        if (!range) {
          await song.set("loop", false);
          this._liveLoopOk = false;
          return;
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          await song.set("loop_start", range.start);
          await song.set("loop_length", range.end - range.start);
          await song.set("loop", true);
          const [start, length, on] = await Promise.all([
            song.get("loop_start"), song.get("loop_length"), song.get("loop"),
          ]);
          if (close(start, range.start) && close(length, range.end - range.start) && on) {
            this._liveLoopOk = true;
            return;
          }
        }
        throw new Error("Live did not accept the loop brackets");
      } catch (err) {
        this._liveLoopOk = false;
        console.error("[ableton] Could not set Live loop brackets:", err.message);
      }
    });
    return this._liveLoopChain;
  }

  /* ── Setlist meta ────────────────────────────────────────────────────────── */
  async reloadSetlist() {
    await this._loadSetlist();
    this._resetMixer(); // tracks/returns may have changed
    this._broadcastNow();
  }

  /* ── Lyrics tagger (/lyrics/tag) ────────────────────────────────────────── */
  // Lyric tracks are addressed by the id the lyrics payload already uses
  // ("<index>:<display name>"), so a renamed or reordered track is noticed.
  _lyricTrack(trackId) {
    return this.lyricTracks.find((t, i) => `${i}:${parseTrackName(t.name).name}` === String(trackId)) || null;
  }

  // A song owns everything from its locator up to the next song's locator,
  // the same rule the lyrics pages use to group lines. Songs are addressed
  // by orderKey ("name@position"): ids are regenerated on every reload, and
  // each write reloads.
  _songRange(songKey) {
    const song = this.setlist.find((s) => s.orderKey === String(songKey));
    return song ? { song, range: { start: song.time, end: this._nextSongTime(song) } } : null;
  }

  // Lines already on a lyric track inside one song, with raw clip names
  // (their [flags] intact), so the tagger can start from them; plus the
  // song's range in beats (end: null for the last song in the set).
  getLyricSongLines(trackId, songKey) {
    const ref = this._lyricTrack(trackId);
    const found = this._songRange(songKey);
    if (!ref || !found) return null;
    const lines = ref.clips
      .filter((c) => inRange(c.start, found.range) && String(c.name || "").trim())
      .sort((a, b) => a.start - b.start)
      .map((c) => ({ text: String(c.name), start: c.start, end: c.end }));
    const { start, end } = found.range;
    return { lines, range: { start, end: Number.isFinite(end) ? end : null } };
  }

  /** Replace a song's clips on a lyric track with freshly tagged lines. */
  async writeLyrics({ trackId, songKey, lines } = {}) {
    const ref = this._lyricTrack(trackId);
    if (!ref) throw userError("Lyrics track not found. Reload and pick it again.");
    const found = this._songRange(songKey);
    if (!found) throw userError("Song not found");
    const { clips, errors } = planLyricWrite(lines, found.range);
    if (errors.length) throw userError(errors[0]);
    if (!clips.length) throw userError("No tagged lines to write");
    return this._replaceLyricClips(String(trackId), ref, found, clips);
  }

  /** Put back what the last write (or restore) replaced. Restoring twice redoes. */
  async restoreLyrics() {
    const backup = this._lyricsBackup;
    if (!backup) throw userError("Nothing to restore");
    const ref = this._lyricTrack(backup.trackId);
    if (!ref || ref.name !== backup.trackName) throw userError("The lyrics track has changed since the last write, so it can't be restored");
    const found = this._songRange(backup.songKey);
    if (!found) throw userError("Song not found");
    return this._replaceLyricClips(backup.trackId, ref, found, backup.clips);
  }

  get lyricsBackupInfo() {
    const b = this._lyricsBackup;
    return b ? { songKey: b.songKey, songName: b.songName, trackId: b.trackId, clipCount: b.clips.length } : null;
  }

  async _replaceLyricClips(trackId, ref, { song, range }, clips) {
    if (!this.connected) throw userError("Ableton Live isn't connected");
    if (this._lyricsWriting) throw userError("Already writing lyrics. Wait for it to finish.");
    this._lyricsWriting = true;
    const track = ref.track;
    let changing = false, written = 0;
    try {
      if (!(await track.get("has_midi_input").catch(() => true))) {
        throw userError(`“${ref.name}” is an audio track. Lyrics need a MIDI track.`);
      }
      const mode = await this._clipCreateMode();
      // The 12.1 route goes through a Session slot: find one before deleting anything.
      const slot = mode === "session" ? await this._freeClipSlot(track, ref.name) : null;
      const existing = (await track.get("arrangement_clips")).filter((c) => inRange(c.raw?.start_time, range));
      // Saved before anything changes, so a write that fails half-way can still be undone.
      this._lyricsBackup = {
        trackId, trackName: ref.name, songKey: song.orderKey, songName: song.name,
        clips: existing.map((c) => ({ name: String(c.raw.name ?? ""), start: Number(c.raw.start_time), end: Number(c.raw.end_time) })),
      };
      changing = true;
      for (const clip of existing) await track.deleteClip(clip);
      for (const clip of clips) {
        await this._createLyricClip(track, clip, mode, slot);
        written++;
      }
      console.log(`[ableton] Lyrics: wrote ${written} clips to "${ref.name}" in "${song.name}" (replaced ${existing.length}, ${mode})`);
      return { written, replaced: existing.length, songName: song.name, method: mode };
    } catch (err) {
      if (!changing) throw err;
      throw Object.assign(new Error(`${err.message} (${written} of ${clips.length} lines written; Restore puts the old lines back)`), { status: err.status });
    } finally {
      this._lyricsWriting = false;
      if (changing) await this.reloadSetlist().catch((e) => console.error("[ableton] Reload after lyrics write failed:", e.message));
    }
  }

  // Live 12.2 added Track.create_midi_clip (straight into the arrangement).
  // Older Lives (11, 12.0, 12.1) get there through a temporary Session clip.
  async _clipCreateMode() {
    if (this._clipMode) return this._clipMode;
    const app = this.ableton.application;
    const version = await Promise.all([app.get("major_version"), app.get("minor_version")]).catch(() => null);
    if (!version) return "session"; // unknown: the route that works everywhere, and ask again next time
    const [major, minor] = version.map(Number);
    this._clipMode = major > 12 || (major === 12 && minor >= 2) ? "direct" : "session";
    return this._clipMode;
  }

  async _freeClipSlot(track, trackName) {
    const slots = await track.get("clip_slots");
    const slot = slots.find((s) => s.raw && !s.raw.has_clip);
    if (!slot) {
      throw userError(`“${trackName}” needs one empty clip slot in Session view (Live 12.1 writes clips through it). Clear a slot or add a scene, then try again.`);
    }
    return slot;
  }

  async _createLyricClip(track, clip, mode, slot) {
    const length = clip.end - clip.start;
    if (mode === "direct") {
      const created = await track.createMidiClip(clip.start, length);
      await created.set("name", clip.name);
      return;
    }
    await slot.createClip(length);
    try {
      const temp = await slot.get("clip");
      await temp.set("name", clip.name);
      const placed = await track.duplicateClipToArrangement(temp, clip.start);
      if (placed?.raw && placed.raw.name !== clip.name) await placed.set("name", clip.name);
      const placedLength = Number(placed?.raw?.end_time) - Number(placed?.raw?.start_time);
      if (Number.isFinite(placedLength) && Math.abs(placedLength - length) > 0.01) {
        console.warn(`[ableton] Lyrics: clip "${clip.name}" came out ${placedLength} beats long, expected ${length}`);
      }
    } finally {
      await slot.deleteClip().catch((e) => console.error("[ableton] Could not remove the temporary Session clip:", e.message));
    }
  }

  /* ── Monitor mixer ──────────────────────────────────────────────────────── */
  // In-ear monitor mixing ONLY: the sends from each track into return tracks
  // named with "+RETURN" (e.g. "Drums Return +RETURN"), which feed the in-ear
  // outputs. Nothing else — track volumes, other returns, master — is exposed
  // or settable, so the FOH mix can't be touched from here.
  async getMixer() {
    if (!this.connected) throw new Error("Ableton Live isn't connected");
    if (!this._mixer) {
      const loading = this._loadMixer();
      this._mixer = loading;
      loading.catch(() => { if (this._mixer === loading) this._mixer = null; });
    }
    return this._mixerSnapshot(await this._mixer);
  }

  _mixerSnapshot(mixer) {
    return {
      returns: mixer.returns,
      min: mixer.min, max: mixer.max, scale: mixer.scale,
      tracks: mixer.strips.map((s) => ({
        key: s.key, name: s.name, color: s.color, isGroup: s.isGroup, inGroup: s.inGroup,
        isGuide: s.isGuide, members: s.members,
        sends: Object.fromEntries(Object.entries(s.sends).map(([ri, send]) => [ri, { value: send.value, display: send.display }])),
      })),
      controls: (mixer.controls || []).map((c) => ({
        key: c.key, track: c.track, trackKey: c.trackKey, color: c.color, device: c.device,
        params: c.params.map((p) => ({
          key: p.key, name: p.name, value: p.value, display: p.display,
          min: p.min, max: p.max, quantized: p.quantized, items: p.items,
        })),
      })),
    };
  }

  async _loadMixer() {
    const seq = this._connectSeq;
    // Listeners are collected here and only kept if no reset (reload) happened
    // meanwhile — otherwise they'd pile up next to the fresh load's.
    const gen = this._mixerGen;
    const subs = [];
    const song = this.ableton.song;
    const [returns, tracks] = await Promise.all([song.get("return_tracks"), song.get("tracks")]);
    const monitorReturns = returns
      .map((track, index) => ({ index, name: String(track.raw?.name || ""), color: track.raw?.color ?? null }))
      .filter((r) => /\+RETURN\b/i.test(r.name))
      .map((r) => ({ index: r.index, name: r.name.replace(/\s*\+RETURN\b/gi, "").trim() || r.name, color: r.color }));
    const strips = [];
    let min = 0, max = 1, scale = [];
    if (monitorReturns.length) {
      // Every audible track (sections/lyrics tracks are silent MIDI).
      const usable = tracks.filter((t) => {
        const n = String(t.raw?.name || "");
        return !/^sections$/i.test(n.trim()) && !/\+SECTIONS\b/i.test(n) && !/\+LYRICS\b/i.test(n);
      });
      const loaded = await Promise.all(usable.map(async (track) => {
        const mixerDevice = await track.get("mixer_device");
        return { track, sends: await mixerDevice.get("sends") };
      }));
      // All guide tracks (+GUIDE / +LOOPGUIDE / +JUMPGUIDE) share one fader,
      // placed where the first of them sits.
      let guide = null;
      for (const { track, sends } of loaded) {
        const rawName = String(track.raw.name || "");
        const isGuide = /\+(?:LOOPGUIDE|JUMPGUIDE|GUIDE)\b/i.test(rawName);
        // Strip only LiveControl's own tags; anything else may be what tells two tracks apart.
        const name = rawName.replace(/\s*\+(?:LOOPGUIDE|JUMPGUIDE|GUIDE|RETURN)\b/gi, "").trim() || rawName;
        let strip;
        if (isGuide && guide) {
          strip = guide;
          strip.members.push(name);
        } else {
          strip = {
            key: isGuide ? "guide" : String(track.raw.id),
            name: isGuide ? "Guide" : name, members: isGuide ? [name] : null, isGuide,
            color: track.raw.color ?? null, isGroup: !isGuide && !!track.raw.is_foldable, inGroup: !isGuide && !!track.raw.is_grouped,
            sends: {}, liveTracks: [],
          };
          strips.push(strip);
          if (isGuide) guide = strip;
        }
        strip.liveTracks.push(track); // for level meters (a guide strip shows its loudest track)
        for (const r of monitorReturns) {
          const param = sends[r.index];
          if (!param) continue;
          const send = strip.sends[r.index] ||= { params: [], value: Number(param.raw?.value ?? 0), display: null, busy: false, dirty: false };
          send.params.push(param);
        }
      }
      const sample = strips.flatMap((s) => Object.values(s.sends))[0]?.params[0];
      if (sample) {
        [min, max] = await Promise.all([sample.get("min").catch(() => 0), sample.get("max").catch(() => 1)]);
        // Fader scale labels, in Live's own words ("0 dB", "-12 dB" …).
        scale = (await Promise.all([1, 0.85, 0.7, 0.5, 0.3, 0].map(async (f) => {
          const value = Number(min) + f * (Number(max) - Number(min));
          return { value, label: await this._sendDisplay(sample, value) };
        }))).filter((t) => t.label);
      }
      // Live's own readout ("-12.0 dB") and live sync with changes made in Live.
      await Promise.all(strips.flatMap((strip) => Object.entries(strip.sends).map(async ([ri, send]) => {
        send.display = await this._sendDisplay(send.params[0], send.value);
        for (const param of send.params) {
          const unsub = await param.addListener("value", (value) => this._onSendChanged(strip, Number(ri), Number(value)));
          subs.push(unsub);
        }
      })));
    }
    const controls = await this._loadControls([...tracks, ...returns], subs);
    if (seq !== this._connectSeq || gen !== this._mixerGen) {
      subs.forEach((fn) => { try { Promise.resolve(fn?.()).catch(() => {}); } catch {} });
      throw new Error("The mixer was reloaded while loading; try again");
    }
    this._mixerUnsubs.push(...subs);
    return { returns: monitorReturns, strips, min: Number(min), max: Number(max), scale, controls };
  }

  /* ── Mixer level meters ─────────────────────────────────────────────────── */
  // Levels are polled, not listened to: Live fires meter listeners on every
  // display frame for every track, which would flood the same connection that
  // carries jumps and transport. Instead: only while at least one mixer is
  // open, one round of reads at a time (a slow round just delays the next
  // one, requests never pile up), ~10 per second while playing.
  setMeterWatchers(count) {
    this._meterWatchers = Math.max(0, Number(count) || 0);
    if (this._meterWatchers > 0 && !this._meterLoop) {
      this._meterLoop = this._runMeters()
        .catch((err) => console.error("[ableton] Meter loop stopped:", err.message))
        .finally(() => { this._meterLoop = null; });
    }
  }

  async _runMeters() {
    let lastQuiet = false;
    while (this._meterWatchers > 0) {
      const started = Date.now();
      let wait = METER_IDLE_MS;
      if (this.connected && this._mixer) {
        try {
          const mixer = await this._mixer;
          const quiet = !this.state.isPlaying;
          // Stopped: one round of zeros-or-whatever, then check rarely.
          if (!quiet || !lastQuiet) {
            const levels = {};
            await Promise.all(mixer.strips.map(async (strip) => {
              const values = await Promise.all((strip.liveTracks || []).map((t) =>
                t.get("output_meter_level", false).then(Number).catch(() => 0)));
              levels[strip.key] = Math.round(Math.max(0, ...values.filter(Number.isFinite)) * 1000) / 1000;
            }));
            if (this._meterWatchers > 0) this.onMeters(levels);
          }
          lastQuiet = quiet;
          wait = quiet ? METER_IDLE_MS : METER_INTERVAL_MS;
        } catch {
          wait = METER_IDLE_MS; // mixer failed to load or Live dropped: try again later
        }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.max(20, wait - (Date.now() - started))));
    }
  }

  /**
   * Performer controls: devices you opt in by renaming them in Live with
   * "+CONTROL" (e.g. a Utility on the click named "Click Gain +CONTROL").
   * "+CONTROL[Gain, Mute]" exposes only those parameters. Only top-level
   * devices on tracks and return tracks; nothing else becomes settable.
   */
  async _loadControls(tracks, subs = this._mixerUnsubs) {
    const out = [];
    for (const track of tracks) {
      const devices = await Promise.resolve(track.get?.("devices")).catch(() => []);
      for (const device of Array.isArray(devices) ? devices : []) {
        const devName = String(device.raw?.name || "");
        const m = devName.match(/\+CONTROL(?:\[([^\]]*)\])?/i);
        if (!m) continue;
        const only = m[1] ? m[1].split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) : null;
        const params = await device.get("parameters").catch(() => []);
        const chosen = only
          ? only.map((n) => params.find((p) => String(p.raw?.name || "").toLowerCase() === n)).filter(Boolean)
          : params;
        const loaded = await Promise.all(chosen.map(async (param) => {
          const quantized = !!param.raw.is_quantized;
          const [min, max, items] = await Promise.all([
            param.get("min").catch(() => 0), param.get("max").catch(() => 1),
            quantized ? param.get("value_items").catch(() => []) : [],
          ]);
          const value = Number(param.raw.value);
          const rawName = String(param.raw.name || "");
          return {
            key: String(param.raw.id), param, value,
            name: rawName === "Device On" ? "On" : rawName,
            min: Number(min), max: Number(max), quantized,
            items: Array.isArray(items) ? items.map(String) : [],
            display: await this._sendDisplay(param, value), busy: false, dirty: false,
          };
        }));
        if (!loaded.length) continue;
        const rawTrackName = String(track.raw?.name || "");
        const trackName = rawTrackName.replace(/\s*\+[A-Z]+\b/gi, "").trim();
        // Same key as the track's mixer strip (all guide tracks share "guide"),
        // so a strip's channel view can find its devices.
        const trackKey = /\+(?:LOOPGUIDE|JUMPGUIDE|GUIDE)\b/i.test(rawTrackName) ? "guide" : String(track.raw?.id);
        const control = {
          key: String(device.raw.id), track: trackName, trackKey, color: track.raw?.color ?? null,
          device: devName.replace(/\s*\+CONTROL(?:\[[^\]]*\])?/i, "").trim() || String(device.raw.class_name || "Device"),
          params: loaded,
        };
        for (const entry of loaded) {
          const unsub = await entry.param.addListener("value", (v) => this._onParamChanged(entry, Number(v))).catch(() => null);
          if (unsub) subs.push(unsub);
        }
        out.push(control);
      }
    }
    return out;
  }

  _onParamChanged(entry, value) {
    if (entry.value === value && entry.display) return;
    entry.value = value;
    if (entry.busy) { entry.dirty = true; return; }
    entry.busy = true;
    (async () => {
      do {
        entry.dirty = false;
        entry.display = await this._sendDisplay(entry.param, entry.value);
      } while (entry.dirty);
      entry.busy = false;
      this.onMixerChange({ type: "param", key: entry.key, value: entry.value, display: entry.display });
    })();
    this.onMixerChange({ type: "param", key: entry.key, value, display: null });
  }

  async setControlParam(key, value) {
    const mixer = await this._mixer;
    if (!mixer) throw new Error("Open the mixer first");
    const entry = mixer.controls.flatMap((c) => c.params).find((p) => p.key === String(key));
    if (!entry) throw new Error("Only +CONTROL device parameters can be changed");
    let v = Number(value);
    if (!Number.isFinite(v)) throw new Error("Invalid value");
    v = Math.min(entry.max, Math.max(entry.min, v));
    if (entry.quantized) v = Math.round(v);
    await entry.param.set("value", v);
    entry.display = null;
    this._onParamChanged(entry, v);
    return v;
  }

  async _sendDisplay(param, value) {
    try { return String(await param.sendCommand("str_for_value", [value])); }
    catch { return null; }
  }

  // A send changed (here, on another device, or in Live): refresh Live's
  // readout and tell every device. Readout requests are coalesced.
  _onSendChanged(strip, returnIndex, value) {
    const send = strip.sends[returnIndex];
    if (!send) return;
    if (send.value === value && send.display) return; // grouped members echo the same value
    send.value = value;
    if (send.busy) { send.dirty = true; return; }
    send.busy = true;
    (async () => {
      do {
        send.dirty = false;
        send.display = await this._sendDisplay(send.params[0], send.value);
      } while (send.dirty);
      send.busy = false;
      this.onMixerChange({ type: "send", key: strip.key, returnIndex, value: send.value, display: send.display });
    })();
    this.onMixerChange({ type: "send", key: strip.key, returnIndex, value, display: null });
  }

  async setMonitorSend(trackKey, returnIndex, value) {
    const mixer = await this._mixer;
    if (!mixer) throw new Error("Open the mixer first");
    const ri = Number(returnIndex);
    if (!mixer.returns.some((r) => r.index === ri)) throw new Error("Only +RETURN (in-ear) returns can be changed");
    const strip = mixer.strips.find((s) => s.key === String(trackKey));
    const send = strip?.sends[ri];
    if (!send) throw new Error("Track or send not found");
    const v = Number(value);
    if (!Number.isFinite(v)) throw new Error("Invalid value");
    const clamped = Math.min(mixer.max, Math.max(mixer.min, v));
    await Promise.all(send.params.map((param) => param.set("value", clamped)));
    send.display = null;
    this._onSendChanged(strip, ri, clamped);
    return clamped;
  }

  _resetMixer() {
    this._mixerGen = (this._mixerGen || 0) + 1;
    const unsubs = this._mixerUnsubs;
    this._mixerUnsubs = [];
    unsubs.forEach((fn) => { try { Promise.resolve(fn?.()).catch(() => {}); } catch {} });
    if (this._mixer) {
      this._mixer = null;
      this.onMixerChange({ type: "reset" });
    }
  }

  updateSongMeta(songId, updates) {
    const song = this.setlist.find((s) => s.id === songId);
    if (!song) return;
    Object.assign(song, updates);
    this._broadcastNow();
  }

  reorderSetlist(orderedIds) {
    if (!Array.isArray(orderedIds) || orderedIds.length !== this.setlist.length ||
        new Set(orderedIds).size !== this.setlist.length ||
        orderedIds.some((id) => !this.setlist.some((song) => song.id === id))) {
      throw new Error("Order must contain every song exactly once");
    }
    const map      = new Map(this.setlist.map((s) => [s.id, s]));
    const reordered = orderedIds.map((id) => map.get(id));
    this.setlist = reordered;
    this.state.setlist = this._serializeSetlist();
    this._updateActivePosition(this._currentBeatTime); // activeSongIndex is a display-order index
    this._broadcastNow();
  }
}
