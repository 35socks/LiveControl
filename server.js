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

/* ── Who may talk to the server ──────────────────────────────────────────── */
// LiveControl runs on a LAN with no login, so two browser tricks matter:
//  • Any web page a crew member has open could fire "simple" cross-site
//    requests (e.g. POST /api/stop). Writes must carry a JSON content type,
//    which a foreign page can only send after a CORS preflight that this
//    server never approves; and an Origin, if sent, must match the Host.
//  • DNS rebinding (evil.com resolving to this Mac): only accept Host names
//    that are an IP address, localhost, a .local name or a single-label name.
function allowedHost(hostHeader) {
  const host = String(hostHeader || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(":") || host === "localhost" ||
    /\.(local|lan|home|internal|localdomain|home\.arpa)$/.test(host) || /^[a-z0-9-]+$/.test(host);
}
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || origin === "null") return !origin;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
app.use((req, res, next) => {
  if (!allowedHost(req.headers.host)) return res.status(403).type("text/plain").send("Unknown host");
  if (req.path.startsWith("/api") && req.method !== "GET" && req.method !== "HEAD") {
    const json = String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json");
    if (!json || !sameOrigin(req)) return res.status(403).json({ ok: false, error: "Requests must come from LiveControl" });
  }
  next();
});

app.use(express.json({ limit: "256kb" }));
// Malformed or oversized JSON bodies would otherwise throw inside
// express.json() and come back as a raw 500.
app.use((err, req, res, next) => {
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ ok: false, error: "Malformed JSON body" });
  }
  if (err?.type === "entity.too.large") return res.status(413).json({ ok: false, error: "Request too large" });
  next(err);
});
app.use(express.static(path.join(__dirname, "public")));
// Synchronized lyrics live on their own page so they can be opened on any device.
app.get("/lyrics", (req, res) => res.sendFile(path.join(__dirname, "public", "lyrics.html")));
// Lyrics tagger: hold Space while Live plays to write lyric clips.
app.get("/lyrics/tag", (req, res) => res.sendFile(path.join(__dirname, "public", "lyrics-tag.html")));
// User-built views (big buttons, crew displays…). Layouts are stored on the host.
app.get("/canvas", (req, res) => res.sendFile(path.join(__dirname, "public", "canvas.html")));
// In-ear monitor mixer (sends to +RETURN returns only).
app.get("/mixer", (req, res) => res.sendFile(path.join(__dirname, "public", "mixer.html")));

const server = createServer(app);
// Clients only ever send tiny messages (comms-hello); a foreign page can't
// open a socket (Origin must match), and dead phones are dropped by a ping.
const wss    = new WebSocketServer({
  server,
  maxPayload: 8 * 1024,
  verifyClient: ({ req }) => allowedHost(req.headers.host) && sameOrigin(req),
});
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 15000);
heartbeat.unref();
wss.on("connection", (ws) => { ws.isAlive = true; ws.on("pong", () => { ws.isAlive = true; }); });

// Two kinds of socket: the main one (playback state, lyrics, canvases) and
// "/comms" (messages only), so Comms adds no traffic to the state stream.
// A third kind, "/meters", carries only mixer level meters (~10 per second)
// and exists only while a mixer is open, so the meters cost nothing otherwise.
function broadcast(data, { comms = false } = {}) {
  const msg = JSON.stringify(data);
  for (const client of wss.clients) {
    // Skip a client that has stopped reading (bad Wi-Fi) instead of queueing
    // ten full states a second for it.
    if (client.readyState === 1 && !client.isMeters && !!client.isComms === comms && client.bufferedAmount < 1024 * 1024) client.send(msg);
  }
}

const meterClients = new Set();
function sendMeters(levels) {
  const msg = JSON.stringify({ type: "meters", payload: levels });
  // A slow client (bad Wi-Fi) just skips frames instead of buffering them.
  for (const ws of meterClients) if (ws.readyState === 1 && ws.bufferedAmount < 64 * 1024) ws.send(msg);
}

const comms = new Comms((type, payload) => broadcast({ type, payload }, { comms: true }));

const bridge = new AbletonBridge(
  (state) => broadcast({ type: "state", payload: state }),
  (lyrics) => broadcast({ type: "lyrics", payload: lyrics }),
  (event) => broadcast({ type: "mixer", payload: event }),
  sendMeters,
);

wss.on("connection", (ws, req) => {
  const pathname = new URL(req.url || "/", "http://localhost").pathname;
  if (pathname === "/meters") {
    ws.isMeters = true;
    meterClients.add(ws);
    bridge.setMeterWatchers(meterClients.size);
    const leave = () => { meterClients.delete(ws); bridge.setMeterWatchers(meterClients.size); };
    ws.on("close", leave);
    ws.on("error", leave);
    return;
  }
  if (pathname === "/comms") {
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
  // Errors the bridge marks as the user's (status 400) aren't server faults.
  catch (e) { console.error("[api]", e.message); fail(res, e.message, e.status || 500); }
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
const LIVE_ROUTES = /^\/api\/(play|stop|continue|next-cue|prev-cue|tempo|jump\/|reload|loop|mixer|lyrics\/(write|restore))/;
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
  const name = req.body?.name;
  if (name != null && typeof name !== "string") return fail(res, "name must be text");
  await bridge.setSetlistName(name);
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

/* ── Lyrics tagger ───────────────────────────────────────────────────────── */
// Lines already on a lyric track in a song (raw clip names, flags intact).
app.get("/api/lyrics/lines", (req, res) => {
  const found = bridge.getLyricSongLines(req.query.track, req.query.song);
  if (!found) return fail(res, "Lyrics track or song not found", 404);
  ok(res, { ...found, backup: bridge.lyricsBackupInfo });
});

// Errors the user can fix (bad lines, no free slot…) come back as 400.
async function lyricsWrite(res, fn) {
  try { ok(res, await fn()); }
  catch (e) {
    console.error("[api] Lyrics:", e.message);
    fail(res, e.message, e.status || 500);
  }
}

app.post("/api/lyrics/write", (req, res) => lyricsWrite(res, async () => ({
  result: await bridge.writeLyrics({ trackId: req.body?.track, songKey: req.body?.song, lines: req.body?.lines }),
  backup: bridge.lyricsBackupInfo,
})));

app.post("/api/lyrics/restore", (req, res) => lyricsWrite(res, async () => ({
  result: await bridge.restoreLyrics(),
  backup: bridge.lyricsBackupInfo,
})));

/* ── Song metadata ───────────────────────────────────────────────────────── */
// Saved per occurrence ("@name@position") so two songs with the same title
// don't share notes/colour/skip; also under the title when it's unique, so
// it survives moving the song in the arrangement.
async function saveSongMeta(song, updates) {
  await setSongMeta("@" + song.orderKey, updates);
  if (bridge.setlist.filter((s) => s.name === song.name).length === 1) await setSongMeta(song.name, updates);
}


app.post("/api/song/:songId/notes", (req, res) =>
  wrap(res, async () => {
    const song = bridge.setlist.find((s) => s.id === req.params.songId);
    if (!song) return fail(res, "Song not found");
    const notes = req.body?.notes ?? "";
    if (typeof notes !== "string") return fail(res, "notes must be text");
    if (notes.length > 4000) return fail(res, "Notes are limited to 4000 characters");
    await saveSongMeta(song, { notes });
    bridge.updateSongMeta(song.id, { notes });
    ok(res);
  })
);

app.post("/api/song/:songId/color", (req, res) =>
  wrap(res, async () => {
    const song = bridge.setlist.find((s) => s.id === req.params.songId);
    if (!song) return fail(res, "Song not found");
    const color = req.body?.color ?? "";
    if (typeof color !== "string" || !/^[a-z]{0,10}$/.test(color)) return fail(res, "Unknown colour");
    await saveSongMeta(song, { color });
    bridge.updateSongMeta(song.id, { color });
    ok(res);
  })
);

app.post("/api/song/:songId/exclude", (req, res) =>
  wrap(res, async () => {
    const song = bridge.setlist.find((s) => s.id === req.params.songId);
    if (!song) return fail(res, "Song not found");
    const excluded = !!req.body.excluded;
    await saveSongMeta(song, { excluded });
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
