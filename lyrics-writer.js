/**
 * lyrics-writer.js — turns lines tagged in the Lyrics tagger (/lyrics/tag)
 * into the clips that get written onto a +LYRICS track.
 *
 * Pure functions (no Ableton access) so they can be unit tested.
 * All times are in beats (arrangement position), like everywhere else.
 */

export const MAX_LINES = 1000;
export const MAX_TEXT = 500;
export const MIN_CLIP_BEATS = 1 / 16;   // shortest clip Live is asked to create
const EPS = 1e-6;

/** Is an arrangement position inside a song's range [start, end)? */
export function inRange(beat, range) {
  const b = Number(beat);
  return Number.isFinite(b) && b >= range.start - EPS && b < range.end - EPS;
}

/**
 * @param lines  [{ text, start, end }] as tagged (end may be missing)
 * @param range  { start, end } of the song (end may be Infinity)
 * @returns { clips: [{ name, start, end }], errors: [string] }
 *   Clips are sorted, never overlap (a line ends where the next one starts
 *   at the latest) and stay inside the song.
 */
export function planLyricWrite(lines, range) {
  const errors = [];
  if (!Array.isArray(lines)) return { clips: [], errors: ["lines must be an array"] };
  if (lines.length > MAX_LINES) return { clips: [], errors: [`Too many lines (max ${MAX_LINES})`] };

  const tagged = [];
  lines.forEach((line, i) => {
    const text = String(line?.text ?? "").replace(/[\r\n]+/g, " ").trim();
    if (!text) return;
    const start = Number(line?.start);
    if (line?.start == null || !Number.isFinite(start)) return; // untagged lines are skipped
    if (text.length > MAX_TEXT) { errors.push(`Line ${i + 1} is longer than ${MAX_TEXT} characters`); return; }
    if (!inRange(start, range)) { errors.push(`Line ${i + 1} (“${text}”) starts outside this song`); return; }
    const end = Number(line?.end);
    tagged.push({ index: i, name: text, start, end: Number.isFinite(end) && end > start ? end : null });
  });

  tagged.sort((a, b) => a.start - b.start);
  const clips = [];
  tagged.forEach((line, k) => {
    const next = tagged[k + 1];
    const limit = Math.min(next ? next.start : Infinity, range.end);
    let end = line.end ?? Math.min(line.start + 4, limit);  // no end tagged: one bar, at most
    end = Math.min(end, limit);
    if (end - line.start < MIN_CLIP_BEATS - EPS) {
      if (next && next.start - line.start < MIN_CLIP_BEATS - EPS) {
        errors.push(`Lines ${line.index + 1} and ${next.index + 1} start at the same moment — re-tag one of them`);
        return;
      }
      end = Math.min(line.start + MIN_CLIP_BEATS, range.end);
    }
    clips.push({ name: line.name, start: line.start, end });
  });
  return { clips, errors };
}
