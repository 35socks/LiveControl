// Mixer level meters: polled from Live only while someone watches, one round at a time.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

let AbletonBridge;
before(async () => {
  process.env.LIVECONTROL_DATA_DIR = await mkdtemp(path.join(tmpdir(), "lc-meters-"));
  ({ AbletonBridge } = await import("../ableton.js"));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeTrack(level, { delay = 0, stats } = {}) {
  return {
    level,
    get: async (prop) => {
      assert.equal(prop, "output_meter_level");
      if (stats) { stats.reads++; stats.inFlight++; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight); }
      if (delay) await sleep(delay);
      if (stats) stats.inFlight--;
      return level;
    },
  };
}

function makeBridge(strips, { playing = true } = {}) {
  const frames = [];
  const bridge = new AbletonBridge(() => {}, () => {}, () => {}, (levels) => frames.push(levels));
  bridge.connected = true;
  bridge.state.isPlaying = playing;
  bridge._mixer = Promise.resolve({ strips });
  return { bridge, frames };
}

test("sends each strip's level about 10 times a second; a guide strip shows its loudest track", async () => {
  const { bridge, frames } = makeBridge([
    { key: "drums", liveTracks: [fakeTrack(0.5)] },
    { key: "guide", liveTracks: [fakeTrack(0.2), fakeTrack(0.7123456)] },
  ]);
  bridge.setMeterWatchers(1);
  await sleep(350);
  bridge.setMeterWatchers(0);
  assert.ok(frames.length >= 3 && frames.length <= 5, `${frames.length} frames in 350 ms`);
  assert.deepEqual(frames[0], { drums: 0.5, guide: 0.712 });
});

test("nothing is read from Live while nobody watches, and it stops when the last one leaves", async () => {
  const stats = { reads: 0, inFlight: 0, maxInFlight: 0 };
  const { bridge, frames } = makeBridge([{ key: "a", liveTracks: [fakeTrack(0.3, { stats })] }]);
  await sleep(150);
  assert.equal(stats.reads, 0, "no watchers, no reads");
  bridge.setMeterWatchers(2);
  await sleep(150);
  bridge.setMeterWatchers(1);
  await sleep(100);
  assert.ok(frames.length >= 2, "still running with one watcher left");
  bridge.setMeterWatchers(0);
  await sleep(150);
  const n = stats.reads;
  await sleep(250);
  assert.equal(stats.reads, n, "stopped");
});

test("a slow Live never gets overlapping rounds of requests", async () => {
  const stats = { reads: 0, inFlight: 0, maxInFlight: 0 };
  const { bridge } = makeBridge([{ key: "a", liveTracks: [fakeTrack(0.3, { delay: 180, stats })] }]);
  bridge.setMeterWatchers(1);
  await sleep(600);
  bridge.setMeterWatchers(0);
  assert.equal(stats.maxInFlight, 1, "one read at a time per track");
  assert.ok(stats.reads <= 4, `${stats.reads} reads in 600 ms with 180 ms per read`);
});

test("while stopped, one round is sent and then Live is only checked occasionally", async () => {
  const stats = { reads: 0, inFlight: 0, maxInFlight: 0 };
  const { bridge, frames } = makeBridge([{ key: "a", liveTracks: [fakeTrack(0, { stats })] }], { playing: false });
  bridge.setMeterWatchers(1);
  await sleep(700);
  bridge.setMeterWatchers(0);
  assert.equal(frames.length, 1, "one frame (drops the meters to zero), then quiet");
  assert.equal(stats.reads, 1);
});

test("no mixer loaded or Live disconnected: the loop waits instead of failing", async () => {
  const { bridge, frames } = makeBridge([]);
  bridge._mixer = null;
  bridge.setMeterWatchers(1);
  await sleep(150);
  bridge.connected = false;
  bridge._mixer = Promise.reject(new Error("gone"));
  bridge._mixer.catch(() => {});
  await sleep(150);
  bridge.setMeterWatchers(0);
  assert.equal(frames.length, 0);
});
