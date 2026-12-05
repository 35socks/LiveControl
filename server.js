/**
 * server.js — LiveControl main server
 */

import express from "express";
import { createServer } from "http";
import { WebSocketServer } from "ws";
import path from "path";
import { fileURLToPath } from "url";
import { AbletonBridge } from "./ableton.js";
import { setSongMeta, saveOrder, listCanvases, getCanvas, saveCanvas, deleteCanvas } from "./storage.js";
import os from "os";
import { writeFile } from "fs/promises";
import { readFileSync } from "fs";
import { qrSvg, qrTerminal } from "./qr.js";
import { Comms } from "./comms.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number.parseInt(process.env.PORT || "3000", 10);

const app = express();
app.use(express.json({ limit: "1mb" }));
// Malformed JSON bodies would otherwise throw inside express.json() and
// crash the request with an unhandled error / raw stack trace.
app.use((err, req, res, next) => {
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ ok: false, error: "Malformed JSON body" });
  }
  next(err);
});
app.use(express.static(path.join(__dirname, "public")));
// Synchronized lyrics live on their own page so they can be opened on any device.
app.get("/lyrics", (req, res) => res.sendFile(path.join(__dirname, "public", "lyrics.html")));
// User-built views (big buttons, crew displays…). Layouts are stored on the host.
app.get("/canvas", (req, res) => res.sendFile(path.join(__dirname, "public", "canvas.html")));
// In-ear monitor mixer (sends to +RETURN returns only).
app.get("/mixer", (req, res) => res.sendFile(path.join(__dirname, "public", "mixer.html")));

const server = createServer(app);
const wss    = new WebSocketServer({ server });

// Two kinds of socket: the main one (playback state, lyrics, canvases) and
// "/comms" (messages only), so Comms adds no traffic to the state stream.
function broadcast(data, { comms = false } = {}) {
  const msg = JSON.stringify(data);
  for (const client of wss.clients) {
    if (client.readyState === 1 && !!client.isComms === comms) client.send(msg);
  }
}

const comms = new Comms((type, payload) => broadcast({ type, payload }, { comms: true }));

const bridge = new AbletonBridge(
  (state) => broadcast({ type: "state", payload: state }),
  (lyrics) => broadcast({ type: "lyrics", payload: lyrics }),
  (event) => broadcast({ type: "mixer", payload: event }),
);

wss.on("connection", (ws, req) => {
  if (new URL(req.url || "/", "http://localhost").pathname === "/comms") {
    ws.isComms = true;
    ws.send(JSON.stringify({ type: "comms-init", payload: comms.snapshot() }));
    ws.on("message", (raw) => {
      if (raw.length > 2048) return;
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg?.type === "comms-hello") comms.hello(ws, msg.payload);
    });
    ws.on("close", () => comms.leave(ws));
    ws.on("error", (e) => console.error("[ws] Comms error:", e.message));
    return;
  }
  console.log("[ws] Client connected");
  ws.send(JSON.stringify({ type: "state", payload: bridge.state }));
  ws.send(JSON.stringify({ type: "lyrics", payload: bridge.lyrics }));
  ws.on("close", () => console.log("[ws] Client disconnected"));
  ws.on("error", (e) => console.error("[ws] Error:", e.message));
});

/* ── Helpers ─────────────────────────────────────────────────────────────── */
function ok(res, data = {}) { res.json({ ok: true, ...data }); }
function fail(res, msg, status = 400) { res.status(status).json({ ok: false, error: msg }); }
async function wrap(res, fn) {
  try { await fn(); }
  catch (e) { console.error("[api]", e.message); fail(res, e.message, 500); }
}

/* ── Connect info (QR / device syncing) ──────────────────────────────────── */
// LAN IPv4 addresses other devices can reach, best candidate first
// (Wi-Fi/Ethernet "en0", then private ranges, then anything else).
function lanAddresses() {
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family !== "IPv4" || iface.internal) continue;
      const priv = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(iface.address);
      found.push({ name, address: iface.address, score: (name === "en0" ? 2 : 0) + (priv ? 1 : 0) });
    }
  }
  return found.sort((a, b) => b.score - a.score);
}

function connectUrls() {
  const port = server.address()?.port;
  if (!port) return [];
  return lanAddresses().map(({ name, address }) => ({ label: name, url: `http://${address}:${port}` }));
}

app.get("/api/connect", (req, res) => ok(res, { urls: connectUrls() }));

app.get("/api/connect/qr.svg", (req, res) => {
  const urls = connectUrls();
  const index = Number.parseInt(req.query.i ?? "0", 10);
  const target = urls[Number.isInteger(index) && index >= 0 ? index : 0];
  if (!target) return res.status(404).type("text/plain").send("No network address found");
  res.set("Cache-Control", "no-store").type("image/svg+xml").send(qrSvg(target.url));
});

/* ── State ───────────────────────────────────────────────────────────────── */
app.get("/api/state", (req, res) => res.json({ ok: true, payload: bridge.state }));

/* ── Live-dependent routes ───────────────────────────────────────────────── */
// Commands sent while Live isn't connected would only fail (and ableton-js
// turns them into an uncaught rejection) — answer clearly instead.
const LIVE_ROUTES = /^\/api\/(play|stop|continue|next-cue|prev-cue|tempo|jump\/|reload|loop|mixer)/;
app.use((req, res, next) => {
  if (req.method === "POST" && LIVE_ROUTES.test(req.path) && !bridge.connected) {
    return fail(res, "Ableton Live isn't connected", 503);
  }
  next();
});

/* ── Transport ───────────────────────────────────────────────────────────── */
app.post("/api/play",     (req, res) => wrap(res, async () => { await bridge.play();            ok(res); }));
app.post("/api/stop",     (req, res) => wrap(res, async () => { await bridge.stop();            ok(res); }));
app.post("/api/continue", (req, res) => wrap(res, async () => { await bridge.continuePlaying(); ok(res); }));
app.post("/api/next-cue", (req, res) => wrap(res, async () => { await bridge.jumpToNextCue();  ok(res); }));
app.post("/api/prev-cue", (req, res) => wrap(res, async () => { await bridge.jumpToPrevCue();  ok(res); }));

app.post("/api/tempo", (req, res) => wrap(res, async () => {
  const { bpm } = req.body;
  const val = parseFloat(bpm);
  if (!Number.isFinite(val)) return fail(res, "bpm required");
  await bridge.setTempo(val);
  ok(res);
}));

/* ── Setlist navigation ──────────────────────────────────────────────────── */
app.post("/api/jump/song/:songId", (req, res) =>
  wrap(res, async () => { await bridge.requestJump("song", req.params.songId); ok(res); })
);

app.post("/api/jump/section/:songId/:sectionId", (req, res) =>
  wrap(res, async () => {
    await bridge.requestJump("section", req.params.songId, req.params.sectionId);
    ok(res);
  })
);

app.post("/api/jump/note/:noteId", (req, res) =>
  wrap(res, async () => { await bridge.jumpToNote(req.params.noteId); ok(res); })
);

app.post("/api/jump/time", (req, res) => wrap(res, async () => {
  const beat = Number(req.body.beat);
  if (!Number.isFinite(beat)) return fail(res, "beat required");
  await bridge.jumpToBeat(beat);
  ok(res);
}));

app.post("/api/jump-mode", (req, res) => wrap(res, async () => {
  await bridge.setJumpMode(req.body.mode);
  ok(res, { mode: bridge.jumpMode });
}));

app.post("/api/settings/stop-after-song", (req, res) => wrap(res, async () => {
  await bridge.setStopAfterSong(req.body.enabled);
  ok(res, { enabled: bridge.stopAfterSong });
}));

app.post("/api/settings/setlist-name", (req, res) => wrap(res, async () => {
  await bridge.setSetlistName(req.body.name);
  ok(res, { name: bridge.state.setlistName });
}));

app.post("/api/jump/commit", (req, res) => wrap(res, async () => {
  await bridge.commitPendingJump(req.body.quantized !== false);
  ok(res);
}));

app.post("/api/jump/cancel", (req, res) => {
  bridge.cancelPendingJump();
  ok(res);
});

app.post("/api/reload", (req, res) =>
  wrap(res, async () => { await bridge.reloadSetlist(); ok(res); })
);

app.post("/api/loop", (req, res) => wrap(res, async () => {
  if (req.body.active === false) {
    await bridge.clearLoop();
    return ok(res);
  }
  const loop = req.body.noteId
    ? await bridge.setNoteLoop(req.body.noteId)
    : await bridge.setLoop(req.body.songId, req.body.sectionId || null);
  ok(res, { loop });
}));

/* ── Song metadata ───────────────────────────────────────────────────────── */
app.post("/api/song/:songId/notes", (req, res) =>
  wrap(res, async () => {
    const song = bridge.setlist.find((s) => s.id === req.params.songId);
    if (!song) return fail(res, "Song not found");
    const notes = req.body.notes ?? "";
    await setSongMeta(song.name, { notes });
    bridge.updateSongMeta(song.id, { notes });
    ok(res);
  })
);

app.post("/api/song/:songId/color", (req, res) =>
  wrap(res, async () => {
    const song = bridge.setlist.find((s) => s.id === req.params.songId);
    if (!song) return fail(res, "Song not found");
    const color = req.body.color ?? "";
    await setSongMeta(song.name, { color });
    bridge.updateSongMeta(song.id, { color });
    ok(res);
  })
);

app.post("/api/song/:songId/exclude", (req, res) =>
  wrap(res, async () => {
    const song = bridge.setlist.find((s) => s.id === req.params.songId);
    if (!song) return fail(res, "Song not found");
    const excluded = !!req.body.excluded;
    await setSongMeta(song.name, { excluded });
    bridge.updateSongMeta(song.id, { excluded });
    ok(res);
  })
);

app.post("/api/setlist/reorder", (req, res) =>
  wrap(res, async () => {
    const { order } = req.body;
    if (!Array.isArray(order)) return fail(res, "order must be an array of IDs");
    bridge.reorderSetlist(order);
    await saveOrder(bridge.setlist.map((s) => ({ key: s.orderKey })));
    ok(res);
  })
);

app.post("/api/setlist/reset-order", (req, res) =>
  wrap(res, async () => {
    bridge.resetOrder();
    await saveOrder([]);
    ok(res);
  })
);

/* ── Canvases (stored on the host in canvases.json) ──────────────────────── */
// Every device is told when a canvas changes, so crew screens showing a
// canvas update live while someone edits it elsewhere.
function canvasChanged(id, canvas) {
  broadcast({ type: "canvas", payload: { id, canvas } });
}

app.get("/api/canvases", (req, res) => wrap(res, async () => {
  ok(res, { canvases: await listCanvases() });
}));

app.get("/api/canvases/:id", (req, res) => wrap(res, async () => {
  const canvas = await getCanvas(req.params.id);
  if (!canvas) return fail(res, "Canvas not found", 404);
  ok(res, { canvas });
}));

app.post("/api/canvases", (req, res) => wrap(res, async () => {
  let canvas;
  try { canvas = await saveCanvas(req.body); }
  catch (e) { return fail(res, e.message); }
  canvasChanged(canvas.id, canvas);
  ok(res, { canvas });
}));

app.put("/api/canvases/:id", (req, res) => wrap(res, async () => {
  let canvas;
  try { canvas = await saveCanvas(req.body, req.params.id); }
  catch (e) { return fail(res, e.message); }
  canvasChanged(canvas.id, canvas);
  ok(res, { canvas });
}));

app.delete("/api/canvases/:id", (req, res) => wrap(res, async () => {
  if (!(await deleteCanvas(req.params.id))) return fail(res, "Canvas not found", 404);
  canvasChanged(req.params.id, null);
  ok(res);
}));

// App version (from package.json), shown in Settings.
const VERSION = (() => { try { return JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "package.json"), "utf8")).version; } catch { return null; } })();
app.get("/api/version", (req, res) => ok(res, { version: VERSION }));

/* ── Monitor mixer ───────────────────────────────────────────────────────── */
app.get("/api/mixer", (req, res) => wrap(res, async () => {
  if (!bridge.connected) return fail(res, "Ableton Live isn't connected", 503);
  ok(res, { mixer: await bridge.getMixer() });
}));

app.post("/api/mixer/send", (req, res) => wrap(res, async () => {
  const { track, returnIndex, value } = req.body || {};
  let applied;
  try { applied = await bridge.setMonitorSend(track, returnIndex, value); }
  catch (e) { return fail(res, e.message); }
  ok(res, { value: applied });
}));

// Performer controls: parameters of devices named with "+CONTROL" only.
app.post("/api/mixer/param", (req, res) => wrap(res, async () => {
  const { key, value } = req.body || {};
  let applied;
  try { applied = await bridge.setControlParam(key, value); }
  catch (e) { return fail(res, e.message); }
  ok(res, { value: applied });
}));

/* ── Comms (crew / artist messages) ──────────────────────────────────────── */
app.get("/api/comms", (req, res) => ok(res, comms.snapshot()));

// Track names from the Live set, for "More / Less <track>" requests.
app.get("/api/comms/tracks", (req, res) => ok(res, { tracks: bridge.trackNames || [] }));

app.post("/api/comms", (req, res) => {
  try { ok(res, { message: comms.post(req.body) }); }
  catch (e) { fail(res, e.message); }
});

app.post("/api/comms/:id/ack", (req, res) => {
  const message = comms.ack(req.params.id, req.body);
  if (!message) return fail(res, "Message not found", 404);
  ok(res, { message });
});

app.delete("/api/comms", (req, res) => { comms.clear(); ok(res); });

/* ── 404 + error handling ────────────────────────────────────────────────── */
app.use("/api", (req, res) => fail(res, "Not found", 404));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error("[server] Unhandled error:", err);
  if (res.headersSent) return next(err);
  fail(res, "Internal server error", 500);
});

/* ── Start ───────────────────────────────────────────────────────────────── */
server.listen(PORT, "0.0.0.0", async () => {
  const actualPort = server.address().port;
  if (process.env.PORT_FILE) {
    try { await writeFile(process.env.PORT_FILE, String(actualPort), "utf8"); }
    catch (e) { console.error("[server] Could not write port file:", e.message); }
  }
  const localIP = lanAddresses()[0]?.address ?? "localhost";
  console.log("\n╔════════════════════════════════════════╗");
  console.log("║         LiveControl is running         ║");
  console.log("╠════════════════════════════════════════╣");
  console.log(`║  Local:   http://localhost:${actualPort}         ║`);
  console.log(`║  Network: http://${localIP}:${actualPort}    ║`);
  console.log("╚════════════════════════════════════════╝\n");
  if (localIP !== "localhost") {
    console.log("Scan to open LiveControl on your phone or tablet:\n");
    console.log(qrTerminal(`http://${localIP}:${actualPort}`) + "\n");
  }
  try {
    await bridge.start();
  } catch (e) {
    console.error("[server] Failed to start Ableton bridge:", e.message);
  }
});

/* ── Graceful shutdown ───────────────────────────────────────────────────── */
function shutdown(signal) {
  console.log(`\n[server] ${signal} received, shutting down…`);
  for (const client of wss.clients) client.close();
  server.close(() => {
    console.log("[server] Closed. Bye!");
    process.exit(0);
  });
  // Force-exit if something keeps the event loop alive
  setTimeout(() => process.exit(0), 2000).unref();
}

// A show-control server must not die from one stray failed promise (e.g.
// ableton-js rejects internally when Live drops mid-command). Log and go on.
process.on("unhandledRejection", (reason) => {
  console.error("[server] Unhandled rejection (ignored):", reason?.message || reason);
});

process.on("SIGINT",  () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
