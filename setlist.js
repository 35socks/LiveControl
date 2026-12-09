/**
 * setlist.js — Parses Ableton cue points into a structured setlist
 *
 * Naming conventions supported:
 *   Song Title          → song entry (plain name)
 *   [Song Title]        → song entry (bracket notation)
 *   > Section Name      → section within current song
 *   --- STOP ---        → auto-stop marker
 *   [STOP]              → auto-stop marker
 *   [NEXTMARKER]         → the song's real starting point (skips lead-in
 *                          silence) — jumping to the song jumps here instead
 *   // anything         → comment, ignored
 *   !! TUNE DOWN !!     → note marker: a message for the band/crew, shown
 *                         when playback reaches it (belongs to the song it
 *                         falls in; never a song or section itself)
 *
 * Flags anywhere in a song or section name (removed from the shown name):
 *   +LOOP / +LOOPFULL   → loop this marker's region automatically when
 *                         playback reaches it, until the loop is switched off
 *                         (a song marker's region runs to its first section,
 *                         or to the song's end if it has none)
 *   +LOOP:N             → as +LOOP, but plays the region N times, then plays on
 *   +PAUSE              → playback pauses when it reaches this marker (cued
 *                         there, so Play resumes from it)
 *   +SKIP, +END         → sections only (see below)
 *
 * AbleSet extras (see parseLocatorExtras): {description}, #tags, [color],
 * [m:ss] duration, [nosong], [.class]; ">> Section" marks a quick section.
 */

// "+LOOP" / "+LOOPFULL" as a word anywhere in the name ("+LOOPGUIDE" etc. don't match).
// An optional ":N" ("+LOOP:4") plays the region N times in total, then plays on.
const LOOP_FLAG = /(?:^|\s)\+(LOOPFULL|LOOP)(?::(\d+))?\b/i;
const NAME_FLAGS = /\s*\+(?:(?:LOOPFULL|LOOP)(?::\d+)?|SKIP|END|PAUSE)\b/gi;
const loopModeOf = (name) => name.match(LOOP_FLAG)?.[1].toUpperCase() ?? null;
const loopCountOf = (name) => {
  const n = Number.parseInt(name.match(LOOP_FLAG)?.[2] ?? "", 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const pauseOf = (name) => /(?:^|\s)\+PAUSE\b/i.test(name);

// AbleSet's locator colour names (Tailwind palette).
export const LOCATOR_COLORS = [
  "gray", "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal",
  "cyan", "sky", "blue", "indigo", "violet", "purple", "fuchsia", "pink", "rose",
];
const COLOR_SET = new Set(LOCATOR_COLORS);

/**
 * AbleSet locator extras (all optional, removed from the shown name):
 *   {Capo 2, Key: G}  → description
 *   #rock #encore     → tags
 *   [blue]            → colour (any LOCATOR_COLORS name; "grey" works too)
 *   [3:20]            → duration override (m:ss or h:mm:ss)
 *   [nosong]          → not counted / numbered as a song
 *   [.classname]      → CSS class names
 * A name that is nothing but "[Song Title]" keeps its bracket-title meaning.
 */
export function parseLocatorExtras(raw) {
  let name = String(raw ?? "");
  const out = { description: "", tags: [], color: "", durationSec: null, nosong: false, classes: [] };
  name = name.replace(/\{([^}]*)\}/g, (_, d) => {
    out.description = out.description ? `${out.description} · ${d.trim()}` : d.trim();
    return " ";
  });
  name = name.replace(/(^|\s)#([\p{L}\p{N}_-]+)/gu, (_, pre, tag) => {
    out.tags.push(tag);
    return pre;
  });
  name = name.replace(/\s*\[([^\]]+)\]/g, (whole, inner) => {
    const v = inner.trim().toLowerCase();
    if (COLOR_SET.has(v) || v === "grey") { out.color = v === "grey" ? "gray" : v; return " "; }
    if (v === "nosong") { out.nosong = true; return " "; }
    if (/^\.[\w-]+$/.test(v)) { out.classes.push(inner.trim().slice(1)); return " "; }
    const dur = /^(?:(\d+):)?(\d{1,3}):([0-5]\d)$/.exec(v);
    if (dur) { out.durationSec = (Number(dur[1] || 0) * 3600) + Number(dur[2]) * 60 + Number(dur[3]); return " "; }
    return whole; // e.g. "[Song Title]" — leave it alone
  });
  out.name = name.replace(/\s+/g, " ").trim();
  // "[blue]" alone etc. would leave nothing — then it was really a title.
  if (!out.name) return { ...out, name: String(raw ?? "").trim(), color: "", nosong: false, durationSec: null, classes: [] };
  return out;
}

import { createHash } from "crypto";

// Stable ids: the same marker (kind + name + position) gets the same id on
// every reload, so anything holding an id — a queued jump, a loop, an open
// dialog on a phone — still points at the right song/section afterwards.
// Short hex so they're URL-safe; a counter separates exact duplicates.
function stableIds() {
  const seen = new Map();
  return (kind, name, time) => {
    const key = `${kind}|${name}|${Number(time).toFixed(3)}`;
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    return createHash("sha1").update(n > 1 ? `${key}#${n}` : key).digest("hex").slice(0, 16);
  };
}

export function parseCuePoints(cuePoints, sectionClips = []) {
  const setlist = [];
  const makeId = stableIds();
  let currentSong = null;
  let currentSongHasExplicitStart = false;
  let currentSongEndMarker = null;
  let pendingNotes = []; // notes placed before the first song

  const sortedCues = [...cuePoints].sort((a, b) => a.raw.time - b.raw.time);

  for (let i = 0; i < sortedCues.length; i++) {
    const cue = sortedCues[i];
    const name = (cue.raw.name || "").trim();
    const time = cue.raw.time;

    // Skip comments
    if (name.startsWith("//") || name.startsWith("*") || name.startsWith("[STOP] SETSTOP;")) continue;

    // Note marker: "!! THIS IS A NOTE !!" — flags may follow the closing
    // "!!" ("!! TUNE DOWN !! +LOOP"); the closing "!!" is optional.
    if (name.startsWith("!!")) {
      const body = name.slice(2);
      const close = body.indexOf("!!");
      const text = (close >= 0 ? body.slice(0, close) : body).replace(NAME_FLAGS, "").trim();
      if (!text) continue;
      const entry = { id: makeId("note", text, time), text, time, cueObject: cue, loopMode: loopModeOf(name), loopCount: loopCountOf(name) };
      if (currentSong) currentSong.noteMarkers.push(entry); else pendingNotes.push(entry);
      continue;
    }

    // AbleSet uses a song-end locator to end the current song without
    // stopping the transport. This is distinct from an AUTOSTOP marker.
    if (/^(?:>{3}\s*)?SONG\s+END\b/i.test(name)) {
      if (currentSong) {
        currentSong.songEndMarkers.push({ time, cueObject: cue });
        currentSongEndMarker = time;
      }
      continue;
    }

    // Stop marker
    if (isStopMarker(name)) {
      if (currentSong) {
        currentSong.stopMarkers.push({ time, cueObject: cue });
      }
      continue;
    }

    // Real starting point of the current song (skips lead-in silence).
    // Only the first one found after a song's own cue point is used.
    if (isNextMarker(name)) {
      if (currentSong && !currentSongHasExplicitStart) {
        currentSong.startCue = { time, cueObject: cue };
        currentSongHasExplicitStart = true;
      }
      continue;
    }

    // Section within current song
    if (name.startsWith(">")) {
      if (currentSong) {
        // ">> Chorus" = quick-access section (AbleSet). A third ">" would be
        // a transition ("Intro >>> Verse"), which only appears mid-name.
        const quick = /^>>(?!>)/.test(name);
        const rawSectionName = name.replace(/^>>?(?!>)/, "").trim();
        const startsEnd = /\+END\b/i.test(rawSectionName);
        const extras = parseLocatorExtras(rawSectionName.replace(NAME_FLAGS, ""));
        currentSong.sections.push({
          id: makeId("section", rawSectionName, time),
          name: extras.name,
          loopMode: loopModeOf(rawSectionName),
          loopCount: loopCountOf(rawSectionName),
          pause: pauseOf(rawSectionName),
          quick,
          description: extras.description,
          color: extras.color,
          skipped: /\+SKIP\b/i.test(rawSectionName),
          startsEnd,
          time,
          cueObject: cue,
        });
      }
      continue;
    }

    // New song
    // A leading dot on a song cue marks the end of the song before it.
    // The cue itself still starts the next song and is not displayed with
    // the dot in AbleSet's setlist.
    const songEndBeforeNext = /^\.\s*/.test(name);
    if (songEndBeforeNext && currentSong) {
      currentSong.songEndMarkers.push({ time, cueObject: cue });
      currentSongEndMarker = time;
    }
    const extras = parseLocatorExtras(name.replace(/^\.\s*/, "").replace(NAME_FLAGS, ""));
    const songName = cleanName(extras.name);
    currentSong = {
      id: makeId("song", songName, time),
      name: songName,
      time,
      // Stable across reloads, including when two songs share a title.
      orderKey: `${songName}@${Number(time).toFixed(3)}`,
      cueObject: cue,
      // Defaults to the song's own cue; overwritten if a [NEXTMARKER]
      // cue is found before the next song entry.
      startCue: { time, cueObject: cue },
      loopMode: loopModeOf(name),
      loopCount: loopCountOf(name),
      pause: pauseOf(name),
      description: extras.description,
      tags: extras.tags,
      locatorColor: extras.color,
      durationOverrideSec: extras.durationSec,
      nosong: extras.nosong,
      classes: extras.classes,
      sections: [],
      stopMarkers: [],
      songEndMarkers: [],
      noteMarkers: setlist.length ? [] : pendingNotes.splice(0),
      // These get merged from storage (notes, color, excluded)
      notes: "",
      color: "",
      excluded: false,
    };
    currentSongHasExplicitStart = false;
    currentSongEndMarker = null;
    setlist.push(currentSong);
  }

  // Section clips are AbleSet's alternative to section locators. The
  // locator at the same beat always wins, matching AbleSet's documented
  // precedence. Clip length is intentionally ignored: its start defines
  // the section and the next section defines its end.
  for (const clip of sectionClips) {
    const time = Number(clip.time);
    if (!Number.isFinite(time)) continue;
    const song = [...setlist].reverse().find((item) => item.time <= time);
    if (!song || song.sections.some((section) => Math.abs(section.time - time) < 0.001)) continue;
    const rawName = String(clip.name || "").trim();
    if (!rawName) continue;
    const extras = parseLocatorExtras(rawName.replace(NAME_FLAGS, ""));
    song.sections.push({
      id: makeId("clip-section", rawName, clip.time),
      name: extras.name,
      loopMode: loopModeOf(rawName),
      loopCount: loopCountOf(rawName),
      pause: pauseOf(rawName),
      quick: false,
      description: extras.description,
      color: extras.color,
      skipped: /\+SKIP\b/i.test(rawName),
      startsEnd: /\+END\b/i.test(rawName),
      time,
      cueObject: null,
    });
  }

  for (const song of setlist) {
    song.sections.sort((a, b) => a.time - b.time);
    let afterEnd = false;
    for (const section of song.sections) {
      section.skipped = section.skipped || section.startsEnd || afterEnd;
      if (section.startsEnd) afterEnd = true;
    }
  }

  // Calculate durations
  for (let i = 0; i < setlist.length; i++) {
    const song = setlist[i];
    const nextSongTime = i + 1 < setlist.length ? setlist[i + 1].time : null;
    const stopTime = song.stopMarkers
      .map((stop) => stop.time)
      .filter((time) => time > song.time)
      .sort((a, b) => a - b)[0] ?? null;
    const songEndTime = song.songEndMarkers
      .map((marker) => marker.time)
      .filter((time) => time > song.time)
      .sort((a, b) => a - b)[0] ?? null;
    const endTime = stopTime ?? songEndTime ?? nextSongTime;
    song.songEndTime = songEndTime;
    song.endTime = endTime;
    song.duration = endTime !== null ? endTime - song.time : null;

    // +END keeps optional sections available for direct jumps but removes
    // their time from the normal song duration and progress display.
    const endFlagSection = song.sections.find((section) => section.startsEnd);
    if (endFlagSection) {
      song.displayEndTime = Math.min(song.endTime ?? endFlagSection.time, endFlagSection.time);
      song.durationWithoutEnd = song.displayEndTime - song.time;
    } else {
      song.displayEndTime = song.endTime;
      song.durationWithoutEnd = song.duration;
    }
  }

  return setlist;
}

function isStopMarker(name) {
  const lower = name.toLowerCase();
  return (
    lower === "[stop]" ||
    lower === "stop" ||
    lower.includes("autostop") ||
    lower.includes("--- stop ---") ||
    lower.startsWith("[stop]")
  );
}

function isNextMarker(name) {
  const lower = name.toLowerCase().replace(/\s+/g, "");
  return lower === "[nextmarker]" || lower === "nextmarker";
}

function cleanName(name) {
  // Remove surrounding brackets: [Song Title] → Song Title
  return name.replace(/^\.(\s*)/, "").replace(/^\[(.+)\]$/, "$1").trim();
}

/**
 * Merge saved metadata (notes, colors, order, excluded) onto a parsed setlist.
 * meta = { songs: { [originalName]: { notes, color, excluded } }, order: [name, ...] }
 */
export function mergeMetadata(setlist, meta) {
  if (!meta) return setlist;

  // Apply per-song metadata
  for (const song of setlist) {
    // Per occurrence first ("name@position", so two songs with the same title
    // keep their own notes/colour/skip), then by title (older saves).
    const own = (k) => (meta.songs && Object.hasOwn(meta.songs, k) ? meta.songs[k] : undefined);
    const saved = own("@" + song.orderKey) ?? own(song.name);
    if (saved) {
      song.notes = saved.notes ?? "";
      song.color = saved.color ?? "";
      song.excluded = saved.excluded ?? false;
    }
  }

  // Apply custom order if saved
  if (meta.order && meta.order.length > 0) {
    const orderMap = new Map(meta.order.map((item, i) => [
      typeof item === "string" ? item : item?.key,
      i,
    ]).filter(([key]) => key));
    setlist.sort((a, b) => {
      // Read old name-only order files while preferring occurrence-safe keys.
      const ai = orderMap.get(a.orderKey) ?? orderMap.get(a.name) ?? 9999;
      const bi = orderMap.get(b.orderKey) ?? orderMap.get(b.name) ?? 9999;
      return ai - bi;
    });
  }

  return setlist;
}

/**
 * Format seconds as MM:SS
 */
export function formatTime(seconds) {
  if (seconds == null || isNaN(seconds)) return "--:--";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/**
 * Given a setlist and current playhead time, find which song is active.
 * Returns the song index or -1.
 */
export function findActiveSong(setlist, currentTime) {
  if (!setlist.length) return -1;
  let activeIdx = -1;
  for (let i = 0; i < setlist.length; i++) {
    if (currentTime >= setlist[i].time) {
      activeIdx = i;
    } else {
      break;
    }
  }
  return activeIdx;
}

/**
 * Given a song and current playhead time, find active section index.
 */
export function findActiveSection(song, currentTime) {
  if (!song?.sections?.length) return -1;
  let activeIdx = -1;
  for (let i = 0; i < song.sections.length; i++) {
    if (currentTime >= song.sections[i].time) {
      activeIdx = i;
    } else {
      break;
    }
  }
  return activeIdx;
}
