// Regressions for bugs found in the 4.0 code audit (each failed before its fix).
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

let AbletonBridge, parseCuePoints, storage;
before(async () => {
  process.env.LIVECONTROL_DATA_DIR = await mkdtemp(path.join(tmpdir(), "lc-audit-"));
  ({ AbletonBridge } = await import("../ableton.js"));
  ({ parseCuePoints } = await import("../setlist.js"));
  storage = await import("../storage.js");
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cue = (time, name) => ({ raw: { time, name }, jump: async () => {} });
const track = (name, clips = []) => ({
  raw: { name }, set: async () => {},
  get: async () => { await sleep(10); return clips.map((c) => ({ raw: c })); },
});
function fakeSong(cues, tracks = [], { refuseLoop = false, onSet = () => {} } = {}) {
  const props = { is_playing: true, current_song_time: 0, tempo: 600, loop: false, loop_start: 0, loop_length: 0 };
  return {
    props,
    song: {
      get: async (k) => { await sleep(2); return k === "cue_points" ? cues : k === "tracks" ? tracks : props[k]; },
      set: async (k, v) => { if (refuseLoop && k === "loop") throw new Error("refused"); props[k] = v; onSet(k, v); },
      stopPlaying: async () => {}, startPlaying: async () => {},
    },
  };
}
function bridgeFor(live) {
  const b = new AbletonBridge(() => {}, () => {});
  b.ableton = { song: live.song };
  return b;
}

test("ids are stable across reloads (a queued jump or open dialog keeps working)", () => {
  const cues = [cue(0, "A"), cue(8, "> Verse"), cue(16, "!! TUNE !!"), cue(32, "B")];
  const a = parseCuePoints(cues), b = parseCuePoints(cues);
  assert.deepEqual(a.map((s) => s.id), b.map((s) => s.id));
  assert.deepEqual(a[0].sections.map((s) => s.id), b[0].sections.map((s) => s.id));
  assert.equal(a[0].noteMarkers[0].id, b[0].noteMarkers[0].id);
  assert.match(a[0].id, /^[0-9a-f]{16}$/, "URL-safe");
  // Two songs with the same name at different positions get different ids.
  const dup = parseCuePoints([cue(0, "Interlude"), cue(32, "Interlude")]);
  assert.notEqual(dup[0].id, dup[1].id);
});

test("two overlapping reloads don't duplicate lyric or guide tracks", async () => {
  const live = fakeSong([cue(0, "A"), cue(32, "B")],
    [track("Vox +LYRICS", [{ start_time: 0, end_time: 4, name: "hi" }]), track("Click +GUIDE")]);
  const b = bridgeFor(live);
  await Promise.all([b._loadSetlist(), b._loadSetlist()]);
  assert.equal(b.lyricTracks.length, 1);
  assert.equal(b.guideTracks.length, 1);
});

test("a failed reload keeps the previous setlist", async () => {
  const live = fakeSong([cue(0, "A"), cue(32, "B")]);
  const b = bridgeFor(live);
  await b._loadSetlist();
  live.song.get = async () => { throw new Error("timed out"); };
  await b._loadSetlist();
  assert.deepEqual(b.setlist.map((s) => s.name), ["A", "B"]);
});

test("reordering while stopped keeps the right song highlighted", async () => {
  const b = bridgeFor(fakeSong([cue(0, "A"), cue(32, "B"), cue(64, "C")]));
  await b._loadSetlist();
  b.state.isPlaying = false;
  b._currentBeatTime = 40; b._updateActivePosition(40);
  b.reorderSetlist([b.setlist[2].id, b.setlist[0].id, b.setlist[1].id]);
  assert.equal(b.setlist[b.state.activeSongIndex].name, "B");
});

test("+LOOP still wraps when Live refuses its loop brackets (software fallback)", async () => {
  const b = bridgeFor(fakeSong([cue(0, "A"), cue(8, "> Vamp +LOOP"), cue(16, "> Out"), cue(32, "B")], [], { refuseLoop: true }));
  await b._loadSetlist();
  b.state.isPlaying = true;
  const moves = [];
  b._moveTo = async (t) => moves.push(t.beat);
  for (let beat = 8; beat <= 16.4; beat += 0.2) {
    b._currentBeatTime = beat; b._beatRxAt = Date.now();
    b._updateActivePosition(beat); b._checkAutoStop(beat);
    await sleep(1);
  }
  assert.ok(moves.some((m) => m >= 8 && m < 9), `jumped back to the loop start (${moves})`);
});

test("a loop on the last section isn't broken by the set-order 'flow' jump", async () => {
  const moves = [];
  const live = fakeSong([cue(0, "A"), cue(4, "> Outro +LOOP"), cue(8, "B"), cue(16, "C")], [],
    { onSet: (k, v) => { if (k === "current_song_time") moves.push(v); } });
  const b = bridgeFor(live);
  await b._loadSetlist();
  b.reorderSetlist([b.setlist[0].id, b.setlist[2].id, b.setlist[1].id]); // A runs into B, set says C
  b.state.isPlaying = true; b.state.tempo = 600;
  let beat = 0; const t0 = Date.now(); b._lastSeenTime = 0;
  while (Date.now() - t0 < 2000 && !moves.length) {
    if (live.props.loop && b._liveLoopOk && beat + 0.6 >= live.props.loop_start + live.props.loop_length) beat -= live.props.loop_length;
    beat += 0.6;
    b._currentBeatTime = beat; b._beatRxAt = Date.now();
    b._updateActivePosition(beat); b._checkAutoStop(beat);
    await sleep(60);
  }
  b._clearScheduledJump();
  assert.deepEqual(moves, [], "no jump to song C while looping");
});

test("a notes save during a reload is not lost", async () => {
  await storage.setSongMeta("Seed", { notes: "x" });
  for (let i = 0; i < 20; i++) {
    await storage.clearCache();
    await Promise.all([storage.setSongMeta("Song" + i, { notes: "n" }), storage.loadMeta()]);
    await storage.setSetting("jumpMode", "quantized");
    await storage.clearCache();
    assert.ok((await storage.loadMeta()).songs["Song" + i], `Song${i} kept`);
  }
});

test("a song called __proto__ is just a key", async () => {
  await storage.setSongMeta("__proto__", { notes: "odd name" });
  await storage.clearCache();
  const meta = await storage.loadMeta();
  assert.equal(meta.songs["__proto__"].notes, "odd name");
  assert.equal({}.notes, undefined);
});

test("canvas ids must be short and URL-safe", () => {
  assert.throws(() => storage.sanitizeCanvas({}, "x".repeat(65)), /Invalid canvas id/);
  assert.throws(() => storage.sanitizeCanvas({}, "../etc"), /Invalid canvas id/);
  assert.equal(storage.sanitizeCanvas({}, "abc-123").id, "abc-123");
});

test("song lengths use each song's own tempo, learned while it plays", async () => {
  const live = fakeSong([cue(0, "Slow"), cue(64, "Fast"), cue(128, "End")]);
  const b = bridgeFor(live);
  await b._loadSetlist();
  b.state.isPlaying = true;
  // Play "Fast" (beats 64–128) at 240 BPM.
  b.state.tempo = 240;
  for (let beat = 64; beat <= 127; beat += 0.5) { b._updateActivePosition(beat); b._learnTempo(beat); }
  // Now playing "Slow" at 60 BPM: "Fast" must still list as 64 beats at 240 BPM = 16 s.
  b.state.tempo = 60;
  for (let beat = 0; beat <= 63; beat += 0.5) { b._updateActivePosition(beat); b._learnTempo(beat); }
  const list = b._serializeSetlist();
  const fast = list.find((s) => s.name === "Fast"), slow = list.find((s) => s.name === "Slow");
  assert.ok(Math.abs(fast.listedSec - 16) <= 1, `Fast lists ${fast.listedSec}s`);
  assert.ok(Math.abs(slow.listedSec - 64) <= 1, `Slow lists ${slow.listedSec}s`);
  assert.equal(fast.tempoLearned, true);
});

test("two songs with the same title keep their own notes", async () => {
  const { mergeMetadata } = await import("../setlist.js");
  const set = parseCuePoints([cue(0, "Interlude"), cue(32, "Song"), cue(64, "Interlude")]);
  const meta = { songs: { ["@" + set[2].orderKey]: { excluded: true, notes: "second one" }, Interlude: { notes: "old shared" } }, order: [] };
  mergeMetadata(set, meta);
  assert.equal(set[0].excluded, false);
  assert.equal(set[0].notes, "old shared", "older saves by title still apply");
  assert.equal(set[2].excluded, true);
  assert.equal(set[2].notes, "second one");
});

test("lyrics show even when the set has no song locators", async () => {
  const { buildLyricsPayload } = await import("../lyrics-parser.js");
  const p = buildLyricsPayload([{ name: "V +LYRICS", clips: [{ start: 0, end: 4, name: "hello" }] }], []);
  assert.equal(p.tracks[0].songs[0].items[0].text, "hello");
});

test("Stop After Song waits while the last section loops", async () => {
  const live = fakeSong([cue(0, "A"), cue(4, "> Outro"), cue(8, "B")]);
  const b = bridgeFor(live);
  await b._loadSetlist();
  b.state.isPlaying = true;
  await b.setStopAfterSong(true);
  const a = b.setlist[0];
  await b.setLoop(a.id, a.sections[0].id); // loop 4–8, which is also where A ends
  b._lastSeenTime = 7.5; b._checkAutoStop(7.9);
  assert.equal(b._scheduledStop, null, "no stop armed while looping at the song end");
  await b.clearLoop();
  b._lastSeenTime = 7.5; b._checkAutoStop(7.6);
  assert.ok(b._scheduledStop, "armed once the loop is off");
  b._clearScheduledStop();
});
