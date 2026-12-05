// AbleSet locator extras: {description}, #tags, [color], [m:ss], [nosong],
// [.class], ">>" quick sections, +PAUSE and +LOOP:N.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

let AbletonBridge, parseCuePoints, parseLocatorExtras;
before(async () => {
  process.env.LIVECONTROL_DATA_DIR = await mkdtemp(path.join(tmpdir(), "lc-extras-"));
  ({ AbletonBridge } = await import("../ableton.js"));
  ({ parseCuePoints, parseLocatorExtras } = await import("../setlist.js"));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cues = (defs, live) => defs.map(([time, name]) => ({
  raw: { time, name }, jump: async () => live?.calls.push(["cue.jump", name]),
}));

test("extras are parsed and removed from the name", () => {
  const e = parseLocatorExtras("Follow Night {Capo 1} #rock #encore [blue] [3:20] [.bold]");
  assert.equal(e.name, "Follow Night");
  assert.equal(e.description, "Capo 1");
  assert.deepEqual(e.tags, ["rock", "encore"]);
  assert.equal(e.color, "blue");
  assert.equal(e.durationSec, 200);
  assert.deepEqual(e.classes, ["bold"]);
});

test("bracket titles and unknown brackets are left alone", () => {
  assert.equal(parseLocatorExtras("[Song Title]").name, "[Song Title]");
  assert.equal(parseLocatorExtras("[blue]").name, "[blue]", "a lone colour is a title");
  assert.equal(parseLocatorExtras("Song [live version]").name, "Song [live version]");
});

test("songs and sections carry the extras; existing markers unchanged", () => {
  const set = parseCuePoints(cues([
    [0, "[Intro Song] [red] {Key: E}"],
    [2, "[NEXTMARKER]"],
    [4, ">> Chorus [green] {big} +LOOP:4"],
    [8, "> Bridge +PAUSE"],
    [12, "[STOP]"],
    [16, "Interlude [nosong] [0:00]"],
    [20, "SONG END"],
  ]));
  const [a, b] = set;
  assert.equal(a.name, "Intro Song");
  assert.equal(a.locatorColor, "red");
  assert.equal(a.description, "Key: E");
  assert.equal(a.startCue.time, 2, "[NEXTMARKER] still works");
  assert.equal(a.stopMarkers.length, 1, "[STOP] still works");
  const [chorus, bridge] = a.sections;
  assert.equal(chorus.name, "Chorus");
  assert.equal(chorus.quick, true);
  assert.equal(chorus.color, "green");
  assert.equal(chorus.description, "big");
  assert.equal(chorus.loopMode, "LOOP");
  assert.equal(chorus.loopCount, 4);
  assert.equal(bridge.name, "Bridge");
  assert.equal(bridge.pause, true);
  assert.equal(bridge.quick, false);
  assert.equal(b.name, "Interlude");
  assert.equal(b.nosong, true);
  assert.equal(b.durationOverrideSec, 0);
  assert.equal(b.songEndMarkers.length, 1);
});

function makeBridge(defs) {
  const live = {
    props: { is_playing: true, current_song_time: 0, start_time: 0, tempo: 600 },
    calls: [],
  };
  live.song = {
    get: async (k) => live.props[k],
    set: async (k, v) => { live.calls.push(["set", k, v]); live.props[k] = v; },
    stopPlaying: async () => { live.calls.push(["stop"]); live.props.is_playing = false; },
    startPlaying: async () => { live.calls.push(["start"]); live.props.is_playing = true; },
  };
  const bridge = new AbletonBridge(() => {}, () => {});
  bridge.ableton = { song: live.song };
  bridge.setlist = parseCuePoints(cues(defs, live));
  bridge.state.connected = true;
  bridge.state.isPlaying = true;
  bridge.state.tempo = 600;
  return { bridge, live };
}

// Feed explicit playhead positions, as Live's listener would.
async function feed(bridge, beats) {
  for (const beat of beats) {
    bridge._currentBeatTime = beat;
    bridge._beatRxAt = Date.now();
    bridge._updateActivePosition(beat);
    bridge._checkAutoStop(beat);
    bridge._lastStopCheck = 0; // don't let the 50 ms throttle skip a step
    await sleep(5);
  }
}

test("+PAUSE stops when playback reaches the marker and cues it", async () => {
  const { bridge, live } = makeBridge([[0, "Song"], [4, "> Break +PAUSE"], [8, "SONG END"]]);
  bridge._lastSeenTime = 3.6;
  await feed(bridge, [3.8, 4.1]);
  await sleep(20);
  assert.equal(live.calls.filter((c) => c[0] === "stop").length, 1, "stopped once");
  assert.equal(live.props.start_time, 4, "cued at the pause marker");
});

test("+PAUSE does not fire when jumping onto it", async () => {
  const { bridge, live } = makeBridge([[0, "Song"], [4, "> Break +PAUSE"], [8, "SONG END"]]);
  bridge._lastSeenTime = 1;
  await feed(bridge, [4.05, 4.2]);
  await sleep(20);
  assert.ok(!live.calls.some((c) => c[0] === "stop"));
});

test("+LOOP:3 loops twice, then lets the third pass play on", async () => {
  const { bridge } = makeBridge([[0, "Song"], [4, "> Vamp +LOOP:3"], [8, "> Out"], [12, "SONG END"]]);
  bridge._lastSeenTime = 3.5;
  await feed(bridge, [3.8, 4.2, 6, 7.8]);
  assert.equal(bridge.state.loop?.count, 3);
  assert.equal(bridge.state.loop?.pass, 1);
  await feed(bridge, [4.1, 6, 7.9]); // wrap 1
  assert.equal(bridge.state.loop?.pass, 2);
  await feed(bridge, [4.05]);        // wrap 2 → last pass, loop off
  await sleep(20);
  assert.equal(bridge.state.loop, null, "loop switched off for the final pass");
  await feed(bridge, [6, 7.9]);
  assert.equal(bridge.state.loop, null, "stays off within the same region");
  await feed(bridge, [8.1, 9]);
  assert.equal(bridge.state.activeSectionIndex, 1, "played on into the next section");
});
