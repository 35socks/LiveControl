/**
 * storage.js — Reads/writes setlist-meta.json for persistent metadata
 * (notes, colors, virtual order, excluded songs), and canvases.json for the
 * user-built Canvas views. Both live in LIVECONTROL_DATA_DIR on the host, so
 * nothing depends on a browser's cache.
 */

import { readFile, writeFile, rename, mkdir } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { randomUUID } from "crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.LIVECONTROL_DATA_DIR || __dirname;
const META_FILE = path.join(DATA_DIR, "setlist-meta.json");
const CANVAS_FILE = path.join(DATA_DIR, "canvases.json");

let cache = null;

// Serializes writes so rapid-fire calls (e.g. drag-reorder followed
// immediately by a notes save) can't interleave and clobber each other —
// each write now waits for the previous one to finish before starting.
let writeQueue = Promise.resolve();

// One shared load: concurrent callers get the same object, so an edit made
// while a reload is reading the file can't land in a copy that's discarded.
let loadPromise = null;

export function loadMeta() {
  if (cache) return Promise.resolve(cache);
  loadPromise ??= readMeta().then((meta) => { cache = meta; loadPromise = null; return meta; });
  return loadPromise;
}

// Song names come from Live; a null-prototype map means a song called
// "__proto__" is just a key.
const dict = (obj) => Object.assign(Object.create(null), obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {});

async function readMeta() {
  if (!existsSync(META_FILE)) return { songs: dict(), order: [], settings: {} };
  try {
    const parsed = JSON.parse(await readFile(META_FILE, "utf8"));
    // Older releases could write `songs` as an array. Recover cleanly so
    // metadata edits can be saved again instead of silently disappearing.
    return {
      songs: dict(parsed?.songs),
      order: Array.isArray(parsed?.order) ? parsed.order : [],
      settings: parsed?.settings && typeof parsed.settings === "object" && !Array.isArray(parsed.settings)
        ? parsed.settings
        : {},
    };
  } catch (e) {
    console.error("[storage] Failed to load meta:", e.message);
    return { songs: dict(), order: [], settings: {} };
  }
}

// Atomic (temp file + rename) and serialized through one queue, so a crash
// mid-write can never leave a half-written file behind.
function queueWrite(file, snapshot) {
  const write = writeQueue.catch(() => {}).then(async () => {
    try {
      await mkdir(DATA_DIR, { recursive: true });
      const tempFile = `${file}.tmp`;
      await writeFile(tempFile, snapshot, "utf8");
      await rename(tempFile, file);
    } catch (e) {
      console.error(`[storage] Failed to save ${path.basename(file)}:`, e.message);
      throw e;
    }
  });
  writeQueue = write;
  return write;
}

// Writes the object the caller changed (not whatever `cache` points at now).
function saveMeta(meta) {
  return queueWrite(META_FILE, JSON.stringify(meta, null, 2));
}

export async function setSongMeta(songName, updates) {
  const meta = await loadMeta();
  meta.songs[songName] = { ...(meta.songs[songName] || {}), ...updates };
  await saveMeta(meta);
  return meta.songs[songName];
}

export async function saveOrder(orderKeys) {
  const meta = await loadMeta();
  meta.order = orderKeys;
  await saveMeta(meta);
}

export async function setSetting(key, value) {
  const meta = await loadMeta();
  meta.settings[key] = value;
  await saveMeta(meta);
  return value;
}

// Re-read from disk on the next load — after any queued write has landed,
// so the reload can't read a file that's missing a just-saved edit.
export async function clearCache() {
  await writeQueue.catch(() => {});
  cache = null;
}

/* ── Canvases ────────────────────────────────────────────────────────────── */
// canvases.json = { canvases: [{ id, name, columns, rows, locked, widgets:
//   [{ id, type, x, y, w, h, options }], createdAt, updatedAt }] }

const CANVAS_LIMITS = { canvases: 100, widgets: 200, name: 80, optionsBytes: 8000 };
let canvasCache = null;

let canvasLoad = null;
function loadCanvasFile() {
  if (canvasCache) return Promise.resolve(canvasCache);
  canvasLoad ??= readCanvasFile().finally(() => { canvasLoad = null; });
  return canvasLoad;
}

async function readCanvasFile() {
  try {
    const parsed = JSON.parse(await readFile(CANVAS_FILE, "utf8"));
    const list = Array.isArray(parsed?.canvases) ? parsed.canvases : [];
    canvasCache = {
      canvases: list.map((c) => {
        try {
          const clean = sanitizeCanvas(c, c?.id);
          if (typeof c.updatedAt === "string") clean.updatedAt = c.updatedAt;
          return clean;
        } catch { return null; }
      }).filter(Boolean),
    };
  } catch (e) {
    if (e.code !== "ENOENT") {
      // Keep the unreadable file instead of overwriting it on the next save.
      console.error("[storage] canvases.json unreadable, backing it up:", e.message);
      await rename(CANVAS_FILE, `${CANVAS_FILE}.corrupt-${Date.now()}`).catch(() => {});
    }
    canvasCache = { canvases: [] };
  }
  return canvasCache;
}

function saveCanvasFile() {
  return queueWrite(CANVAS_FILE, JSON.stringify(canvasCache, null, 2));
}

const int = (value, min, max, fallback) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

// Canvas ids: short and URL-safe. A longer/odd id is refused (it used to be
// cut to 64 chars, so later saves never matched and made duplicates).
function canvasId(raw) {
  if (raw == null || raw === "") return randomUUID();
  const id = String(raw);
  if (!/^[\w-]{1,64}$/.test(id)) throw new Error("Invalid canvas id");
  return id;
}

/** Validates/normalises a canvas from a client. Throws on unusable input. */
export function sanitizeCanvas(input, id) {
  if (!input || typeof input !== "object") throw new Error("Canvas must be an object");
  const columns = int(input.columns, 2, 48, 12);
  const rows = int(input.rows, 2, 48, 8);
  const widgets = Array.isArray(input.widgets) ? input.widgets : [];
  if (widgets.length > CANVAS_LIMITS.widgets) throw new Error(`A canvas can hold at most ${CANVAS_LIMITS.widgets} widgets`);
  return {
    id: canvasId(id || input.id),
    name: String(input.name ?? "Untitled canvas").trim().slice(0, CANVAS_LIMITS.name) || "Untitled canvas",
    columns,
    rows,
    locked: !!input.locked,
    widgets: widgets.map((w) => {
      const x = int(w?.x, 0, columns - 1, 0);
      const y = int(w?.y, 0, rows - 1, 0);
      let options = w?.options && typeof w.options === "object" && !Array.isArray(w.options) ? w.options : {};
      if (JSON.stringify(options).length > CANVAS_LIMITS.optionsBytes) options = {};
      return {
        id: String(w?.id || randomUUID()).slice(0, 64),
        type: String(w?.type || "text").slice(0, 40),
        x, y,
        w: int(w?.w, 1, columns - x, 1),
        h: int(w?.h, 1, rows - y, 1),
        options,
      };
    }),
    createdAt: typeof input.createdAt === "string" ? input.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export async function listCanvases() {
  return (await loadCanvasFile()).canvases;
}

export async function getCanvas(id) {
  return (await loadCanvasFile()).canvases.find((c) => c.id === id) || null;
}

/** Creates (no id / unknown id) or replaces a canvas. Returns the stored copy. */
export async function saveCanvas(input, id = null) {
  const data = await loadCanvasFile();
  const index = id ? data.canvases.findIndex((c) => c.id === id) : -1;
  if (index < 0 && data.canvases.length >= CANVAS_LIMITS.canvases) {
    throw new Error(`At most ${CANVAS_LIMITS.canvases} canvases can be stored`);
  }
  const canvas = sanitizeCanvas(input, index >= 0 ? id : (id || randomUUID()));
  if (index >= 0) {
    canvas.createdAt = data.canvases[index].createdAt;
    data.canvases[index] = canvas;
  } else {
    data.canvases.push(canvas);
  }
  await saveCanvasFile();
  return canvas;
}

export async function deleteCanvas(id) {
  const data = await loadCanvasFile();
  const before = data.canvases.length;
  data.canvases = data.canvases.filter((c) => c.id !== id);
  if (data.canvases.length === before) return false;
  await saveCanvasFile();
  return true;
}
