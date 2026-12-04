import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

let store, dir;
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "lc-canvas-"));
  process.env.LIVECONTROL_DATA_DIR = dir;
  store = await import(`../storage.js?${Date.now()}`);
});

test("sanitizeCanvas clamps widgets into the grid and defaults fields", () => {
  const c = store.sanitizeCanvas({ name: "  ", columns: 6, rows: 4, widgets: [
    { type: "play", x: 10, y: -3, w: 99, h: 0, options: { color: "red" } },
    { x: 2, y: 1, w: 2, h: 2, options: [1, 2] },
  ] });
  assert.equal(c.name, "Untitled canvas");
  assert.deepEqual([c.widgets[0].x, c.widgets[0].y, c.widgets[0].w, c.widgets[0].h], [5, 0, 1, 1]);
  assert.equal(c.widgets[0].options.color, "red");
  assert.equal(c.widgets[1].type, "text");
  assert.deepEqual(c.widgets[1].options, {});
  assert.ok(c.widgets[0].id && c.id);
});

test("too many widgets is rejected", () => {
  assert.throws(() => store.sanitizeCanvas({ widgets: Array.from({ length: 201 }, () => ({})) }), /at most/);
});

test("create, update, list and delete persist to canvases.json on the host", async () => {
  const created = await store.saveCanvas({ name: "Crew", columns: 12, rows: 8, widgets: [{ type: "song", x: 0, y: 0, w: 4, h: 2 }] });
  const onDisk = JSON.parse(await readFile(path.join(dir, "canvases.json"), "utf8"));
  assert.equal(onDisk.canvases[0].name, "Crew");

  const updated = await store.saveCanvas({ ...created, name: "Crew 2" }, created.id);
  assert.equal(updated.id, created.id);
  assert.equal(updated.createdAt, created.createdAt);
  assert.equal((await store.listCanvases()).length, 1);
  assert.equal((await store.getCanvas(created.id)).name, "Crew 2");

  assert.equal(await store.deleteCanvas(created.id), true);
  assert.equal(await store.deleteCanvas(created.id), false);
  assert.equal((await store.listCanvases()).length, 0);
});
