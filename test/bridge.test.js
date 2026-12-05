// AbletonBridge behaviour against a fake Live (no Ableton needed).
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "fs/promises";
import { existsSync } from "fs";
import { tmpdir } from "os";
import path from "path";

let AbletonBridge, parseCuePoints, dataDir;
before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "lc-bridge-"));
  process.env.LIVECONTROL_DATA_DIR = dataDir;
  ({ AbletonBridge } = await import("../ableton.js"));
  ({ parseCuePoints } = await import("../setlist.js"));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Minimal stand-in for ableton-js' song namespace.
function fakeLive() {
  const live = {
    props: { is_playing: true, current_song_time: 0, start_time: 0, tempo: 600 },
    calls: [],
    song: {
      get: async (k) => live.props[k],
      set: async (k, v) => { live.calls.push(["set", k, v]); live.props[k] = v; },
      stopPlaying: async () => { live.calls.push(["stop"]); live.props.is_playing = false; },
      startPlaying: async () => { live.calls.push(["start"]); live.props.is_playing = true; },
    },
  };
  return live;
}

const cue = (time, name, live) => ({ raw: { time, name }, jump: async () => live.calls.push(["cue.jump", name]) });

function makeBridge(cueDefs) {
  const live = fakeLive();
  const bridge = new AbletonBridge(() => {}, () => {});
  bridge.ableton = { song: live.song };
  bridge.setlist = parseCuePoints(cueDefs.map(([t, n]) => cue(t, n, live)));
  bridge.state.connected = true;
  bridge.state.isPlaying = true;
  bridge.state.tempo = live.props.tempo; // 600 BPM → 100 ms per beat
  return { bridge, live };
}

// Play from `from` in real time (ticks every 20 ms) for `ms`, like Live's listener.
async function play(bridge, live, from, ms) {
  const t0 = Date.now();
  bridge._lastSeenTime = from;
  while (Date.now() - t0 < ms) {
    if (!live.props.is_playing) { bridge.state.isPlaying = false; break; }
    const beat = from + ((Date.now() - t0) / 1000) * (live.props.tempo / 60);
    bridge._currentBeatTime = beat;
    bridge._beatRxAt = Date.now();
    bridge._checkAutoStop(beat);
    await sleep(20);
  }
  await sleep(30);
}

const SET = [[0, "Song A"], [2, "> Verse"], [8, "SONG END"], [10, "Song B"], [18, "SONG END"], [20, "Song C"]];

test("SONG END without Stop After Song keeps playing into the next song", async () => {
  const { bridge, live } = makeBridge(SET);
  await play(bridge, live, 7, 400);
  assert.ok(!live.calls.some((c) => c[0] === "stop"), "must not stop");
  assert.ok(live.calls.some((c) => c[0] === "cue.jump" && c[1] === "Song B"), "jumps to the next song");
});

test("Stop After Song stops at a plain SONG END, switches itself off and cues the next song", async () => {
  const { bridge, live } = makeBridge(SET);
  await bridge.setStopAfterSong(true);
  await play(bridge, live, 7, 400);
  assert.equal(live.calls.filter((c) => c[0] === "stop").length, 1, "stops exactly once");
  assert.equal(bridge.stopAfterSong, false, "toggle switched off");
  assert.equal(bridge.state.stopAfterSong, false, "UI told it is off");
  assert.equal(live.props.start_time, 10, "Song B cued for Play");
  assert.ok(!live.calls.some((c) => c[0] === "cue.jump"), "no song-end jump");
});

test("Stop After Song fires on time (timer), not after the next song has started", async () => {
  const { bridge, live } = makeBridge([[0, "Song A"], [8, "Song B"]]);
  await bridge.setStopAfterSong(true);
  let stoppedAt = null;
  const orig = live.song.stopPlaying;
  live.song.stopPlaying = async () => { stoppedAt = bridge._estimatedBeat(); return orig(); };
  await play(bridge, live, 7, 400);
  assert.ok(stoppedAt !== null && Math.abs(stoppedAt - 8) < 0.25, `stopped at ${stoppedAt}`);
});

test("after it has stopped once, the next song plays through again", async () => {
  const { bridge, live } = makeBridge(SET);
  await bridge.setStopAfterSong(true);
  await play(bridge, live, 7, 400);
  live.calls.length = 0;
  live.props.is_playing = true;
  bridge.state.isPlaying = true;
  await play(bridge, live, 17, 400);
  assert.ok(!live.calls.some((c) => c[0] === "stop"), "second song end does not stop");
});

test("a STOP marker with Stop After Song on stops once and clears the toggle", async () => {
  const { bridge, live } = makeBridge([[0, "Song A"], [8, "[STOP]"], [10, "Song B"]]);
  await bridge.setStopAfterSong(true);
  await play(bridge, live, 7, 400);
  assert.equal(live.calls.filter((c) => c[0] === "stop").length, 1);
  assert.equal(bridge.stopAfterSong, false);
  assert.equal(live.props.start_time, 10);
});

test("a queued jump at the same song end is cued instead of the next song", async () => {
  const { bridge, live } = makeBridge(SET);
  bridge.jumpMode = "end-of-song";
  await bridge.setStopAfterSong(true);
  const songC = bridge.setlist.find((s) => s.name === "Song C");
  await bridge.requestJump("song", songC.id);
  await play(bridge, live, 7, 400);
  assert.equal(live.calls.filter((c) => c[0] === "stop").length, 1);
  assert.equal(live.props.start_time, 20, "queued Song C cued");
  assert.equal(bridge.state.pendingJump, null);
});

test("Stop After Song is not saved to disk", async () => {
  const { bridge } = makeBridge(SET);
  await bridge.setStopAfterSong(true);
  const file = path.join(dataDir, "setlist-meta.json");
  const saved = existsSync(file) ? JSON.parse(await readFile(file, "utf8")) : {};
  assert.equal(saved.settings?.stopAfterSong, undefined);
});

test("connect while Live is still loading: retries instead of showing an empty setlist", async () => {
  const live = fakeLive();
  const bridge = new AbletonBridge(() => {}, () => {});
  let cueCalls = 0;
  live.props.cue_points = [cue(0, "Song A", live), cue(10, "Song B", live)];
  live.props.tracks = [];
  const get = live.song.get;
  live.song.get = async (k) => {
    if (k === "cue_points" && ++cueCalls === 1) throw new Error("timed out after 2000 ms");
    return get(k);
  };
  live.song.addListener = async () => {};
  const cleared = [];
  bridge.ableton = { song: live.song, eventListeners: { clear: () => cleared.push(1) } };
  bridge.connected = true;
  bridge._connectSeq = 1;
  await bridge._onConnect(1);
  assert.equal(bridge.state.connected, false, "not 'connected' with an empty setlist");
  await sleep(1300);
  assert.equal(bridge.state.connected, true, "connected after retry");
  assert.deepEqual(bridge.setlist.map((s) => s.name), ["Song A", "Song B"]);
  assert.equal(cleared.length, 1, "listeners re-attached from a clean slate");
});

test("+LOOP is read anywhere in song and section names and removed from the shown name", () => {
  const c = (time, name) => ({ raw: { time, name } });
  const set = parseCuePoints([c(0, "Intro Jam +LOOP"), c(8, "[Song B]"), c(10, "> Verse 1 +LOOP"),
    c(14, "> Bridge +LOOP +SKIP"), c(16, "> Outro"), c(20, "Song C")]);
  assert.equal(set[0].name, "Intro Jam");
  assert.equal(set[0].loopMode, "LOOP");
  assert.equal(set[1].loopMode, null);
  assert.deepEqual(set[1].sections.map((s) => [s.name, s.loopMode]), [["Verse 1", "LOOP"], ["Bridge", "LOOP"], ["Outro", null]]);
});

test("+LOOP marker loops its region automatically until switched off, then re-arms after leaving", async () => {
  const { bridge, live } = makeBridge([[0, "Song A"], [2, "> Verse 1 +LOOP"], [6, "> Chorus"], [10, "Jam +LOOP"], [18, "Song C"]]);
  const range = () => bridge.state.loop && [bridge._loopBeatRange.start, bridge._loopBeatRange.end];

  bridge._updateActivePosition(3);
  assert.equal(bridge.state.loop?.source, "cue");
  assert.deepEqual(range(), [2, 6], "section region");
  await bridge._liveLoopChain;
  assert.equal(live.props.loop, true, "Live's loop switched on");
  assert.equal(live.props.loop_start, 2);
  assert.equal(live.props.loop_length, 4);

  await bridge.clearLoop();
  bridge._updateActivePosition(4);
  assert.equal(bridge.state.loop, null, "stays off after a manual unloop while still in the section");
  await bridge._liveLoopChain;
  assert.equal(live.props.loop, false);

  bridge._updateActivePosition(7);   // plays on into the chorus
  bridge._updateActivePosition(3);   // later comes back to the verse
  assert.equal(bridge.state.loop?.source, "cue", "re-armed after leaving the section");

  bridge._updateActivePosition(12);  // song marker with +LOOP and no sections
  assert.deepEqual(range(), [10, 18], "song marker region");
  assert.equal(bridge.state.loop.sectionId, null);
  await bridge.clearLoop();
  bridge._updateActivePosition(13);
  assert.equal(bridge.state.loop, null, "song loop also stays off after unloop");
});

test("!! note !! markers are notes, not songs, and belong to the song they fall in", () => {
  const c = (time, name) => ({ raw: { time, name } });
  const set = parseCuePoints([c(-4, "!! Welcome !!"), c(0, "press[1]"), c(8, "!! CAPO 2 !!"), c(30, "SONG END"),
    c(32, "!! TUNE DOWN !!"), c(40, "[Maybe When We're Dead]"), c(41, "!! no closing"), c(42, "!!  !!")]);
  assert.deepEqual(set.map((s) => s.name), ["press[1]", "Maybe When We're Dead"]);
  assert.deepEqual(set[0].noteMarkers.map((n) => [n.text, n.time]), [["Welcome", -4], ["CAPO 2", 8], ["TUNE DOWN", 32]]);
  assert.deepEqual(set[1].noteMarkers.map((n) => n.text), ["no closing"]);
});

test("active note shows until the next marker; upcoming note is announced 16 bars ahead", () => {
  const { bridge } = makeBridge([[0, "Song A"], [8, "!! CAPO 2 !!"], [16, "> Verse"], [100, "SONG END"], [104, "!! TUNE DOWN !!"], [112, "Song B"]]);
  bridge.state.signatureNumerator = 4; bridge.state.signatureDenominator = 4;
  const at = (beat) => { bridge._updateActivePosition(beat); return [bridge.state.activeNote?.text ?? null, bridge.state.upcomingNote?.text ?? null]; };
  assert.deepEqual(at(2), [null, "CAPO 2"], "8 beats ahead → upcoming");
  assert.deepEqual(at(9), ["CAPO 2", null], "reached → active");
  assert.deepEqual(at(17), [null, null], "next section marker ends it");
  assert.deepEqual(at(30), [null, null], "TUNE DOWN 74 beats away: beyond 16 bars");
  assert.deepEqual(at(50), [null, "TUNE DOWN"], "within 16 bars (64 beats) → upcoming, even past SONG END");
  assert.equal(bridge.state.upcomingNote.time, 104 * bridge._secondsPerBeat(), "time in seconds");
});

test("note with flags after the closing !! : text is clean and +LOOP is kept", () => {
  const c = (time, name) => ({ raw: { time, name } });
  const set = parseCuePoints([c(0, "press[1]"), c(32, "!! TUNE DOWN !!  +LOOP"), c(40, "Next")]);
  assert.deepEqual(set[0].noteMarkers.map((n) => [n.text, n.loopMode]), [["TUNE DOWN", "LOOP"]]);
});

test("+LOOP note loops from the note to the next marker; a plain note doesn't break a section loop", async () => {
  const { bridge } = makeBridge([[0, "press[1]"], [8, "> Chorus +LOOP"], [12, "!! watch the singer !!"], [16, "SONG END"],
    [18, "!! TUNE DOWN !! +LOOP"], [24, "Maybe"]]);
  bridge._updateActivePosition(13);
  assert.deepEqual([bridge._loopBeatRange.start, bridge._loopBeatRange.end], [8, 16], "chorus loop survives the plain note");
  await bridge.clearLoop();
  bridge._updateActivePosition(19);
  assert.equal(bridge.state.loop?.noteId, bridge.setlist[0].noteMarkers[1].id);
  assert.deepEqual([bridge._loopBeatRange.start, bridge._loopBeatRange.end], [18, 24], "note region runs to the next song");
  await bridge.clearLoop();
  bridge._updateActivePosition(20);
  assert.equal(bridge.state.loop, null, "stays off after unloop");
});

test("SONG END goes to a note in the gap before the next song (the transition)", async () => {
  const { bridge, live } = makeBridge([[0, "press[1]"], [8, "SONG END"], [9, "!! TUNE DOWN !! +LOOP"], [12, "Maybe"]]);
  await play(bridge, live, 7, 300);
  assert.ok(live.calls.some((c) => c[0] === "cue.jump" && c[1] === "!! TUNE DOWN !! +LOOP"), "jumped to the note");
  assert.ok(!live.calls.some((c) => c[0] === "cue.jump" && c[1] === "Maybe"), "not straight to the next song");
});

test("note after SONG END is a gap note: own region, can be looped manually and jumped to", async () => {
  const { bridge, live } = makeBridge([[0, "press[1]"], [4, "!! CAPO 2 !!"], [8, "SONG END"], [9, "!! TUNE DOWN !! +LOOP"], [12, "Maybe"]]);
  const notes = bridge._serializeSetlist()[0].noteMarkers;
  assert.deepEqual(notes.map((n) => [n.text, n.gap]), [["CAPO 2", false], ["TUNE DOWN", true]]);
  assert.equal(notes[1].end, 12 * bridge._secondsPerBeat(), "region ends at the next song");

  await bridge.setNoteLoop(notes[1].id);
  assert.deepEqual([bridge._loopBeatRange.start, bridge._loopBeatRange.end], [9, 12]);
  assert.equal(bridge.state.loop.noteId, notes[1].id);
  bridge._currentBeatTime = 10;
  await bridge.clearLoop();
  bridge._updateActivePosition(10);
  assert.equal(bridge.state.loop, null, "unlooping a +LOOP note doesn't re-engage it");

  bridge.state.isPlaying = false;
  await bridge.jumpToNote(notes[1].id);
  assert.equal(live.props.start_time, 9, "stopped: note cued for Play");
});

// Fake mixer: 3 tracks (one is the SECTIONS track), returns A (FOH reverb) and
// "Drums Return +RETURN" / "Vox Return +RETURN" (in-ears).
function fakeMixerLive(bridge) {
  const events = [];
  const param = (value) => {
    const p = { raw: { value }, listeners: [], value,
      get: async (k) => (k === "min" ? 0 : k === "max" ? 1 : p.value),
      set: async (k, v) => { p.value = v; p.raw.value = v; events.push(["set", v]); },
      sendCommand: async (name, [v]) => `${(v * 10 - 10).toFixed(1)} dB`,
      addListener: async (k, fn) => { p.listeners.push(fn); return () => { p.listeners = p.listeners.filter((f) => f !== fn); }; },
    };
    return p;
  };
  const track = (id, name, sends) => ({ raw: { id, name, color: 0xff0000, is_foldable: false, is_grouped: false },
    get: async () => ({ get: async () => sends }) });
  const sends = { gtr: [param(0.1), param(0.5), param(0.2)], bass: [param(0.3), param(0.6), param(0.7)], sec: [param(0), param(0), param(0)],
    cues: [param(0), param(0.4), param(0)], loopCues: [param(0), param(0.4), param(0)] };
  const returns = [{ raw: { name: "A Reverb", color: 1 } }, { raw: { name: "Drums Return +RETURN", color: 2 } }, { raw: { name: "Vox Return +RETURN", color: 3 } }];
  const tracks = [track("t1", "GTR C", sends.gtr), track("t2", "BASS C", sends.bass), track("t3", "SECTIONS", sends.sec),
    track("t4", "CUES +GUIDE", sends.cues), track("t5", "LOOP CUES +LOOPGUIDE", sends.loopCues)];
  bridge.ableton = { song: { get: async (k) => (k === "return_tracks" ? returns : tracks) } };
  return { sends, events };
}

test("monitor mixer: only +RETURN sends, Live readout, changes and live sync", async () => {
  const mixerEvents = [];
  const bridge = new AbletonBridge(() => {}, () => {}, (e) => mixerEvents.push(e));
  bridge.connected = true;
  const { sends } = fakeMixerLive(bridge);
  const mixer = await bridge.getMixer();
  assert.deepEqual(mixer.returns.map((r) => [r.index, r.name]), [[1, "Drums Return"], [2, "Vox Return"]], "FOH return A excluded");
  assert.deepEqual(mixer.tracks.map((t) => t.name), ["GTR C", "BASS C", "Guide"], "SECTIONS excluded, guides grouped");
  assert.deepEqual(mixer.tracks[2].members, ["CUES", "LOOP CUES"]);
  await bridge.setMonitorSend("guide", 1, 0.8);
  assert.deepEqual([sends.cues[1].value, sends.loopCues[1].value], [0.8, 0.8], "one fader moves every guide track");
  assert.deepEqual(Object.keys(mixer.tracks[0].sends), ["1", "2"]);
  assert.equal(mixer.tracks[0].sends[1].display, "-5.0 dB");

  await assert.rejects(bridge.setMonitorSend("t1", 0, 0.9), /RETURN/, "can't touch the FOH return");
  assert.equal(sends.gtr[0].value, 0.1);
  assert.equal(await bridge.setMonitorSend("t1", 2, 1.5), 1, "clamped to max");
  assert.equal(sends.gtr[2].value, 1);

  sends.bass[1].listeners.forEach((fn) => fn(0.25)); // moved in Live
  await sleep(10);
  const again = await bridge.getMixer();
  assert.equal(again.tracks[1].sends[1].value, 0.25);
  assert.ok(mixerEvents.some((e) => e.type === "send" && e.key === "t2" && e.display === "-7.5 dB"));

  bridge._resetMixer();
  assert.equal(sends.bass[1].listeners.length, 0, "listeners removed on reset");
  assert.equal(sends.loopCues[1].listeners.length, 0, "guide listeners removed too");
  assert.ok(mixerEvents.some((e) => e.type === "reset"));
});

test("performer controls: only +CONTROL devices, filtered params, clamped + rounded, live sync", async () => {
  const events = [];
  const bridge = new AbletonBridge(() => {}, () => {}, (e) => events.push(e));
  bridge.connected = true;
  const mkParam = (id, name, value, { min = 0, max = 1, quantized = false, items = [] } = {}) => {
    const p = { raw: { id, name, value, is_quantized: quantized }, value, listeners: [],
      get: async (k) => ({ min, max, value_items: items, value: p.value }[k]),
      set: async (k, v) => { p.value = v; },
      sendCommand: async (n, [v]) => `${v}`,
      addListener: async (k, fn) => { p.listeners.push(fn); return () => {}; } };
    return p;
  };
  const gain = mkParam("p1", "Gain", 0.5, { min: -1, max: 1 });
  const mute = mkParam("p2", "Mute", 0, { quantized: true, items: ["Off", "On"] });
  const width = mkParam("p3", "Stereo Width", 1);
  const utility = { raw: { id: "d1", name: "Click Gain +CONTROL[Gain, Mute]", class_name: "StereoGain" }, get: async () => [width, gain, mute] };
  const plain = { raw: { id: "d2", name: "FOH Comp", class_name: "Compressor" }, get: async () => [mkParam("p9", "Ratio", 2)] };
  const click = { raw: { id: "t1", name: "Click +GUIDE", color: 1 },
    get: async (k) => (k === "devices" ? [utility, plain] : { get: async () => [] }) };
  bridge.ableton = { song: { get: async (k) => (k === "return_tracks" ? [] : [click]) } };

  const mixer = await bridge.getMixer();
  assert.equal(mixer.controls.length, 1, "only the +CONTROL device");
  const c = mixer.controls[0];
  assert.equal(c.device, "Click Gain");
  assert.equal(c.track, "Click");
  assert.deepEqual(c.params.map((p) => p.name), ["Gain", "Mute"], "filtered, in the listed order");
  assert.deepEqual(c.params[1].items, ["Off", "On"]);

  assert.equal(await bridge.setControlParam("p1", 5), 1, "clamped");
  assert.equal(gain.value, 1);
  assert.equal(await bridge.setControlParam("p2", 0.7), 1, "quantized → rounded");
  await assert.rejects(bridge.setControlParam("p3", 0), /CONTROL/, "unlisted param refused");
  await assert.rejects(bridge.setControlParam("p9", 4), /CONTROL/, "other devices refused");

  gain.listeners.forEach((fn) => fn(-0.5));
  await sleep(10);
  assert.ok(events.some((e) => e.type === "param" && e.key === "p1" && e.value === -0.5));
});

// Songs back to back in the arrangement (no SONG END), as in a "whole
// catalogue in one session" set.
const CATALOGUE = [[0, "Song A"], [10, "Song B"], [20, "Song C"], [30, "Song D"]];

test("set order: a song that runs into its arrangement neighbour jumps to the next song of the SET", async () => {
  const { bridge, live } = makeBridge(CATALOGUE);
  const [a, b, c, d] = bridge.setlist;
  bridge.reorderSetlist([a.id, c.id, b.id, d.id]);
  await play(bridge, live, 8, 350);
  assert.ok(live.calls.some((x) => x[0] === "set" && x[1] === "current_song_time" && x[2] >= 20 && x[2] < 21), "jumped to Song C at A's end");
  assert.ok(!live.calls.some((x) => x[0] === "stop"));
});

test("set order: skipped arrangement neighbour is jumped over", async () => {
  const { bridge, live } = makeBridge(CATALOGUE);
  bridge.setlist[1].excluded = true; // Song B
  await play(bridge, live, 8, 350);
  assert.ok(live.calls.some((x) => x[0] === "set" && x[1] === "current_song_time" && x[2] >= 20 && x[2] < 21), "Song C, not B");
});

test("set order: after the last song of the set, playback stops instead of playing unused songs", async () => {
  const { bridge, live } = makeBridge(CATALOGUE);
  bridge.setlist[2].excluded = true; // Song C
  bridge.setlist[3].excluded = true; // Song D
  await play(bridge, live, 18, 350);  // end of Song B, the last one in the set
  assert.equal(live.calls.filter((x) => x[0] === "stop").length, 1);
});

test("set order: arrangement order = set order → nothing extra happens", async () => {
  const { bridge, live } = makeBridge(CATALOGUE);
  await play(bridge, live, 8, 350);
  assert.ok(!live.calls.some((x) => x[0] === "stop" || (x[0] === "set" && x[1] === "current_song_time")), "plays straight on");
});

// Reordered sets whose songs end with SONG END / STOP markers.
const jumpedTo = (live, name) => live.calls.some((c) => c[0] === "cue.jump" && c[1] === name);

test("reordered + SONG END: each song end goes to the next song of the SET", async () => {
  const { bridge, live } = makeBridge(SET);
  const [a, b, c] = bridge.setlist;
  bridge.reorderSetlist([b.id, a.id, c.id]);
  await play(bridge, live, 17, 300);                // end of B (first in set)
  assert.ok(jumpedTo(live, "Song A"), "B → A");
  live.calls.length = 0;
  await play(bridge, live, 7, 300);                 // end of A
  assert.ok(jumpedTo(live, "Song C"), "A → C");
  assert.ok(!jumpedTo(live, "Song B"), "not back to B");
  assert.ok(!live.calls.some((x) => x[0] === "stop"));
});

test("reordered + SONG END: the arrangement-last song can lead into an earlier one", async () => {
  const { bridge, live } = makeBridge([...SET, [28, "SONG END"]]);
  const [a, b, c] = bridge.setlist;
  bridge.reorderSetlist([c.id, a.id, b.id]);
  await play(bridge, live, 27, 300);                // end of C
  assert.ok(jumpedTo(live, "Song A"), "C → A");
});

test("reordered + SONG END: skipped songs are jumped over", async () => {
  const { bridge, live } = makeBridge(SET);
  const [a, b, c] = bridge.setlist;
  bridge.reorderSetlist([c.id, a.id, b.id]);
  b.excluded = true;
  await play(bridge, live, 7, 300);                 // end of A; B is skipped, nothing after
  assert.ok(!jumpedTo(live, "Song B"), "skipped song not played");
  assert.equal(live.calls.filter((x) => x[0] === "stop").length, 1, "set is over → stop");
});

test("reordered + SONG END: the last song of the set stops instead of playing on into unused songs", async () => {
  const { bridge, live } = makeBridge(SET);
  const [a, b, c] = bridge.setlist;
  bridge.reorderSetlist([b.id, c.id, a.id]);
  await play(bridge, live, 7, 300);                 // end of A, last in the set
  assert.equal(live.calls.filter((x) => x[0] === "stop").length, 1, "stops once");
  assert.ok(!jumpedTo(live, "Song B"), "doesn't carry on into B");
});

test("reordered + STOP: stopping cues the next song of the SET for Play", async () => {
  const { bridge, live } = makeBridge([[0, "Song A"], [8, "STOP"], [10, "Song B"], [18, "STOP"], [20, "Song C"]]);
  const [a, b, c] = bridge.setlist;
  bridge.reorderSetlist([a.id, c.id, b.id]);
  await play(bridge, live, 7, 300);
  assert.equal(live.calls.filter((x) => x[0] === "stop").length, 1);
  assert.equal(live.props.start_time, 20, "Song C cued, not B");
});

test("reordered + Stop After Song: stops at this song's end, cues the next song of the SET", async () => {
  for (const defs of [SET, CATALOGUE]) {
    const { bridge, live } = makeBridge(defs);
    const [a, b, c] = bridge.setlist;
    bridge.reorderSetlist([a.id, c.id, b.id, ...bridge.setlist.slice(3).map((s) => s.id)]);
    await bridge.setStopAfterSong(true);
    await play(bridge, live, 7, 400);
    assert.equal(live.calls.filter((x) => x[0] === "stop").length, 1, "stops once");
    const beforeStop = live.calls.slice(0, live.calls.findIndex((x) => x[0] === "stop"));
    assert.ok(!beforeStop.some((x) => x[0] === "cue.jump" || (x[0] === "set" && x[1] === "current_song_time")), "no jump into another song while playing");
    assert.equal(live.props.start_time, 20, "Song C (next in set) cued for Play");
    assert.equal(bridge.stopAfterSong, false, "switches itself off");
  }
});

// The real session's layout: song 1 ends with SONG END + a "TUNE DOWN" +LOOP
// transition note; song 2 ends with a [STOP].
const REAL = [
  [0, "press[1]"], [2, "> Intro"], [40, "> Chorus 3"], [60, "SONG END"],
  [61, "!! TUNE DOWN !! +LOOP"],
  [64, "Maybe When We're Dead"], [66, "> Intro"], [100, "> Chorus 2"], [120, "[STOP]"],
];

test("real layout, arrangement order: SONG END → TUNE DOWN transition; STOP stops", async () => {
  const { bridge, live } = makeBridge(REAL);
  await play(bridge, live, 59, 300);
  assert.ok(jumpedTo(live, "!! TUNE DOWN !! +LOOP") || live.calls.some((x) => x[0] === "set" && x[1] === "current_song_time" && x[2] >= 61 && x[2] < 62), "goes to TUNE DOWN");
  assert.ok(!live.calls.some((x) => x[0] === "stop"));
  live.calls.length = 0;
  await play(bridge, live, 119, 300);
  assert.equal(live.calls.filter((x) => x[0] === "stop").length, 1, "STOP stops");
});

test("real layout, reordered (Maybe → press[1]): STOP cues press[1]; press[1]'s SONG END stops the show", async () => {
  const { bridge, live } = makeBridge(REAL);
  const [press, maybe] = bridge.setlist;
  bridge.reorderSetlist([maybe.id, press.id]);
  await play(bridge, live, 119, 300);               // end of Maybe
  assert.equal(live.calls.filter((x) => x[0] === "stop").length, 1, "STOP stops");
  assert.equal(live.props.start_time, 0, "press[1] cued for Play");
  live.calls.length = 0;
  live.props.is_playing = true; bridge.state.isPlaying = true;
  await play(bridge, live, 59, 500);                // end of press[1], last in set
  assert.equal(live.calls.filter((x) => x[0] === "stop").length, 1, "SONG END stops");
  assert.ok(!bridge.state.loop?.active, "doesn't get stuck in the TUNE DOWN loop");
  assert.ok(!live.calls.some((x) => x[0] === "set" && x[1] === "current_song_time" && x[2] >= 64 && live.calls.indexOf(x) < live.calls.findIndex((y) => y[0] === "stop")), "doesn't play into Maybe again");
});

test("reset order restores the arrangement order", () => {
  const { bridge } = makeBridge(CATALOGUE);
  const ids = bridge.setlist.map((s) => s.id);
  bridge.reorderSetlist([ids[3], ids[1], ids[0], ids[2]]);
  bridge.resetOrder();
  assert.deepEqual(bridge.setlist.map((s) => s.name), ["Song A", "Song B", "Song C", "Song D"]);
});
