import { test } from "node:test";
import assert from "node:assert/strict";
import { planLyricWrite, inRange, MIN_CLIP_BEATS, MAX_LINES } from "../lyrics-writer.js";

const range = { start: 16, end: 80 };

test("tagged lines become sorted clips; untagged and empty lines are skipped", () => {
  const { clips, errors } = planLyricWrite([
    { text: "second", start: 24, end: 27 },
    { text: "first", start: 16.5, end: 20 },
    { text: "not tagged yet", start: null, end: null },
    { text: "   ", start: 30, end: 31 },
  ], range);
  assert.deepEqual(errors, []);
  assert.deepEqual(clips, [
    { name: "first", start: 16.5, end: 20 },
    { name: "second", start: 24, end: 27 },
  ]);
});

test("a line never runs into the next one or past the song", () => {
  const { clips } = planLyricWrite([
    { text: "a", start: 20, end: 26 },   // overlaps b
    { text: "b", start: 24, end: 90 },   // runs past the next song
  ], range);
  assert.deepEqual(clips.map((c) => [c.start, c.end]), [[20, 24], [24, 80]]);
});

test("a missing end lasts one bar at most; a too-short line gets the minimum length", () => {
  const { clips } = planLyricWrite([
    { text: "no end", start: 20 },
    { text: "close", start: 22, end: null },
    { text: "tiny", start: 40, end: 40.01 },
  ], range);
  assert.deepEqual(clips.map((c) => [c.start, c.end]), [[20, 22], [22, 26], [40, 40 + MIN_CLIP_BEATS]]);
});

test("lines outside the song, or on the same moment, are refused with a readable error", () => {
  assert.match(planLyricWrite([{ text: "early", start: 15, end: 17 }], range).errors[0], /Line 1 \(“early”\) starts outside this song/);
  assert.match(planLyricWrite([{ text: "late", start: 80, end: 81 }], range).errors[0], /outside/);
  assert.match(planLyricWrite([{ text: "a", start: 20, end: 21 }, { text: "b", start: 20, end: 22 }], range).errors[0], /same moment/);
});

test("the last song (no end) accepts anything after its start", () => {
  const { clips, errors } = planLyricWrite([{ text: "x", start: 5000, end: 5004 }], { start: 16, end: Infinity });
  assert.deepEqual(errors, []);
  assert.equal(clips[0].end, 5004);
});

test("bad input is refused", () => {
  assert.deepEqual(planLyricWrite("nope", range).errors, ["lines must be an array"]);
  assert.match(planLyricWrite(Array.from({ length: MAX_LINES + 1 }, () => ({ text: "x", start: 20 })), range).errors[0], /Too many/);
  assert.match(planLyricWrite([{ text: "x".repeat(501), start: 20 }], range).errors[0], /longer than/);
  // Line breaks inside one line would split a clip name; they become spaces.
  assert.equal(planLyricWrite([{ text: "a\nb", start: 20, end: 21 }], range).clips[0].name, "a b");
});

test("inRange is start-inclusive, end-exclusive", () => {
  assert.equal(inRange(16, range), true);
  assert.equal(inRange(80, range), false);
  assert.equal(inRange("nope", range), false);
});
