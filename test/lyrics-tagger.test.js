// Lyrics tagger writes (AbletonBridge.writeLyrics / restoreLyrics) against a fake Live track.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

let AbletonBridge, parseCuePoints;
before(async () => {
  process.env.LIVECONTROL_DATA_DIR = await mkdtemp(path.join(tmpdir(), "lc-tagger-"));
  ({ AbletonBridge } = await import("../ableton.js"));
  ({ parseCuePoints } = await import("../setlist.js"));
});

let nextId = 1;
function fakeClip(name, start, end) {
  const raw = { id: `c${nextId++}`, name, start_time: start, end_time: end };
  return { raw, set: async (k, v) => { raw[k] = v; } };
}

// A MIDI track with arrangement clips and Session slots, like Live 12.1/12.2 exposes them.
function fakeTrack(clips, { freeSlots = 1, midi = true } = {}) {
  const t = {
    calls: [],
    arrangement: clips.map(([n, s, e]) => fakeClip(n, s, e)),
    slots: [],
  };
  const addSlot = (full) => {
    const slot = { raw: { has_clip: full }, clip: full ? fakeClip("session", 0, 4) : null };
    slot.get = async (k) => (k === "clip" ? slot.clip : slot.raw[k]);
    slot.createClip = async (length) => {
      if (slot.clip) throw new Error("slot not empty");
      t.calls.push(["slot.createClip", length]);
      slot.clip = fakeClip("", 0, length);
      slot.raw.has_clip = true;
    };
    slot.deleteClip = async () => { t.calls.push(["slot.deleteClip"]); slot.clip = null; slot.raw.has_clip = false; };
    t.slots.push(slot);
  };
  addSlot(true);
  for (let i = 0; i < freeSlots; i++) addSlot(false);
  t.track = {
    get: async (k) => ({ arrangement_clips: [...t.arrangement], clip_slots: t.slots, has_midi_input: midi })[k],
    deleteClip: async (clip) => {
      t.calls.push(["deleteClip", clip.raw.name]);
      t.arrangement = t.arrangement.filter((c) => c.raw.id !== clip.raw.id);
    },
    duplicateClipToArrangement: async (clip, time) => {
      const copy = fakeClip(clip.raw.name, time, time + (clip.raw.end_time - clip.raw.start_time));
      t.calls.push(["duplicate", clip.raw.name, time]);
      t.arrangement.push(copy);
      return copy;
    },
    createMidiClip: async (start, length) => {
      t.calls.push(["createMidiClip", start, length]);
      const c = fakeClip("", start, start + length);
      t.arrangement.push(c);
      return c;
    },
  };
  t.names = () => [...t.arrangement].sort((a, b) => a.raw.start_time - b.raw.start_time)
    .map((c) => [c.raw.name, c.raw.start_time, c.raw.end_time]);
  return t;
}

const cue = (time, name) => ({ raw: { time, name }, jump: async () => {} });

function makeBridge(track, { version = [12, 1] } = {}) {
  const bridge = new AbletonBridge(() => {}, () => {});
  bridge.ableton = {
    song: { get: async () => null },
    application: { get: async (k) => ({ major_version: version[0], minor_version: version[1] })[k] },
  };
  bridge.connected = true;
  bridge.setlist = parseCuePoints([cue(0, "Song A"), cue(32, "Song B"), cue(64, "Song C")]);
  bridge.lyricTracks = [{ name: "Vocals +LYRICS [blue]", track: track.track, clips: [] }];
  bridge.reloadSetlist = async () => { bridge.reloads = (bridge.reloads || 0) + 1; };
  const key = (name) => bridge.setlist.find((s) => s.name === name).orderKey;
  return { bridge, key, trackId: "0:Vocals" };
}

test("Live 12.1: writes through a temporary Session clip and replaces only the chosen song's clips", async () => {
  const t = fakeTrack([["A old", 4, 8], ["B old 1", 34, 38], ["B old 2", 40, 44], ["C old", 66, 70]]);
  const { bridge, key, trackId } = makeBridge(t);
  const result = await bridge.writeLyrics({
    trackId, songKey: key("Song B"),
    lines: [{ text: "hello", start: 33, end: 35.5 }, { text: "world", start: 36, end: 39 }],
  });
  assert.deepEqual(result, { written: 2, replaced: 2, songName: "Song B", method: "session" });
  assert.deepEqual(t.names(), [
    ["A old", 4, 8], ["hello", 33, 35.5], ["world", 36, 39], ["C old", 66, 70],
  ]);
  assert.ok(!t.calls.some((c) => c[0] === "createMidiClip"), "12.1 has no create_midi_clip");
  assert.equal(t.slots[1].clip, null, "temporary Session clip removed");
  assert.equal(t.calls.filter((c) => c[0] === "slot.createClip").length, 2);
  assert.equal(bridge.reloads, 1, "lyrics reloaded so every screen updates");
});

test("Live 12.2+: creates clips straight in the arrangement", async () => {
  const t = fakeTrack([], { freeSlots: 0 }); // no free slot needed on 12.2
  const { bridge, key, trackId } = makeBridge(t, { version: [12, 2] });
  const result = await bridge.writeLyrics({ trackId, songKey: key("Song A"), lines: [{ text: "one", start: 1, end: 2 }] });
  assert.equal(result.method, "direct");
  assert.deepEqual(t.names(), [["one", 1, 2]]);
  assert.deepEqual(t.calls, [["createMidiClip", 1, 1]]);
});

test("Restore puts the replaced clips back, and restoring again redoes the write", async () => {
  const t = fakeTrack([["old 1", 34, 38], ["old 2", 40, 44]]);
  const { bridge, key, trackId } = makeBridge(t);
  await bridge.writeLyrics({ trackId, songKey: key("Song B"), lines: [{ text: "new", start: 33, end: 36 }] });
  assert.deepEqual(bridge.lyricsBackupInfo, { songKey: key("Song B"), songName: "Song B", trackId, clipCount: 2 });

  await bridge.restoreLyrics();
  assert.deepEqual(t.names(), [["old 1", 34, 38], ["old 2", 40, 44]]);
  await bridge.restoreLyrics();
  assert.deepEqual(t.names(), [["new", 33, 36]]);
});

test("nothing is deleted when the write can't go ahead", async () => {
  const before = [["old", 34, 38]];

  const noSlot = fakeTrack(before, { freeSlots: 0 });
  const a = makeBridge(noSlot);
  await assert.rejects(a.bridge.writeLyrics({ trackId: a.trackId, songKey: a.key("Song B"), lines: [{ text: "x", start: 33, end: 34 }] }),
    (e) => e.status === 400 && /needs one empty clip slot/.test(e.message));
  assert.deepEqual(noSlot.names(), [["old", 34, 38]]);

  const audio = fakeTrack(before, { midi: false });
  const b = makeBridge(audio);
  await assert.rejects(b.bridge.writeLyrics({ trackId: b.trackId, songKey: b.key("Song B"), lines: [{ text: "x", start: 33, end: 34 }] }),
    /audio track/);
  assert.deepEqual(audio.names(), [["old", 34, 38]]);

  const t = fakeTrack(before);
  const c = makeBridge(t);
  await assert.rejects(c.bridge.writeLyrics({ trackId: c.trackId, songKey: c.key("Song B"), lines: [{ text: "x", start: 10, end: 11 }] }),
    (e) => e.status === 400 && /outside this song/.test(e.message));
  await assert.rejects(c.bridge.writeLyrics({ trackId: "0:Other", songKey: c.key("Song B"), lines: [] }), /track not found/);
  await assert.rejects(c.bridge.writeLyrics({ trackId: c.trackId, songKey: "nope@0", lines: [] }), /Song not found/);
  assert.deepEqual(t.names(), [["old", 34, 38]]);
  assert.equal(c.bridge.reloads, undefined, "no reload when nothing changed");
});

test("a write that fails half-way says how far it got and can still be restored", async () => {
  const t = fakeTrack([["old", 34, 38]]);
  const { bridge, key, trackId } = makeBridge(t);
  let n = 0;
  const dup = t.track.duplicateClipToArrangement;
  t.track.duplicateClipToArrangement = async (...args) => { if (++n === 2) throw new Error("Live said no"); return dup(...args); };
  await assert.rejects(bridge.writeLyrics({
    trackId, songKey: key("Song B"),
    lines: [{ text: "a", start: 33, end: 34 }, { text: "b", start: 35, end: 36 }],
  }), /Live said no \(1 of 2 lines written; Restore puts the old lines back\)/);
  assert.equal(t.slots[1].clip, null, "temporary Session clip still cleaned up");
  assert.equal(bridge.reloads, 1);
  t.track.duplicateClipToArrangement = dup;
  await bridge.restoreLyrics();
  assert.deepEqual(t.names(), [["old", 34, 38]]);
});

test("one write at a time", async () => {
  const t = fakeTrack([]);
  const { bridge, key, trackId } = makeBridge(t);
  const lines = [{ text: "a", start: 33, end: 34 }];
  const first = bridge.writeLyrics({ trackId, songKey: key("Song B"), lines });
  await assert.rejects(bridge.writeLyrics({ trackId, songKey: key("Song B"), lines }), /Already writing/);
  await first;
});

test("getLyricSongLines returns raw clip names in the song and its beat range", () => {
  const t = fakeTrack([]);
  const { bridge, key, trackId } = makeBridge(t);
  bridge.lyricTracks[0].clips = [
    { start: 40, end: 44, name: "[blue] second" }, { start: 33, end: 36, name: "first" },
    { start: 70, end: 72, name: "other song" }, { start: 50, end: 51, name: "  " },
  ];
  assert.deepEqual(bridge.getLyricSongLines(trackId, key("Song B")), {
    lines: [{ text: "first", start: 33, end: 36 }, { text: "[blue] second", start: 40, end: 44 }],
    range: { start: 32, end: 64 },
  });
  assert.deepEqual(bridge.getLyricSongLines(trackId, key("Song C")).range, { start: 64, end: null });
  assert.equal(bridge.getLyricSongLines("9:Nope", key("Song B")), null);
});
