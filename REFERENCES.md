# LiveControl — Internal Reference (for Claude)

Read this first in a new session. It explains how the code works so bugs can be
fixed without re-reading everything. Last full study: 2026-12-03 (v2.2.0 in package.json).

---

## 1. What it is

A self-hosted "AbleSet-style" controller for Ableton Live. A Node server talks to
Live through the **ableton-js** MIDI Remote Script (UDP, localhost) and serves a
vanilla-JS web UI to any phone/tablet/computer on the LAN. A small Objective-C
macOS wrapper app (`LiveControlApp.m`) bundles Node and runs the server as a
child process, showing it in a WKWebView plus a menu-bar popover with a QR code.

- Not a git repo. No build step for the frontend.
- `node_modules/` installed 2026-12-03 (ableton-js 4.1.0). Node v26 on the machine.
- User runs Ableton Live 12 Suite. Test set (2026-12-03): songs `press[1]`@16, `!! TUNE DOWN !!`@544,
  `[Maybe When We're Dead]`@576; `SONG END`@543.5; tracks `CUES +GUIDE`, `LOOP CUES +LOOPGUIDE`,
  `Sections +SECTIONS` (clips Prechorus@48, Example Section@496), `LYRICS +LYRICS`; 178 BPM, q_bar.
- Mac app saved settings (`~/Library/Application Support/LiveControl/setlist-meta.json`) had
  `stopAfterSong: true` (now ignored — no longer persisted), `jumpMode: "dynamic"`.
- `/Applications/LiveControl.app` was a stale 2026-11-08 build; replaced 2026-12-03 with the current build.
  Old one kept at `~/Desktop/LCDebugFeatures/Old Versions/LiveControl (Nov 8).app`. To update after changes:
  `npm run build:app`, then move the current /Applications copy into `Old Versions` and `ditto ./LiveControl.app /Applications/LiveControl.app`.
- Build gotcha (2026-12-04): Homebrew node (`/opt/homebrew/bin/node`, v26) is first in PATH and is dynamically linked
  (`@rpath/libnode.147.dylib`, libuv… under /opt/homebrew) → bundled into the app it fails with "LiveControl failed to start".
  build_app.sh now bundles the first *self-contained* node (only /usr/lib + /System deps), i.e. `/usr/local/bin/node`
  (official v22.15.0 universal); override with `NODE_BIN=`. Debug app start: run `Contents/Resources/node Contents/Resources/LiveControl/server.js`
  with `PORT=0 PORT_FILE=… LIVECONTROL_DATA_DIR=…` to see stderr (the app hides it).
- Build gotcha: a Python `xattr` (`/Library/Frameworks/Python.framework/.../bin/xattr`) shadows `/usr/bin/xattr`
  in PATH and crashes on `com.apple.provenance` → build_app.sh now calls `/usr/bin/xattr` explicitly.
- Live also runs the **AbleSet** control surface (embeds AbletonJS 4.0.4) — it uses its own port files, no clash.
- Live log for diagnosing the script: `~/Library/Preferences/Ableton/Live 12.1/Log.txt` (grep `AbletonJS`).
- Tests: `npm test` → `node --test test/*.test.js` (only `lyrics-parser` is tested; 8 tests pass).

- **Versioning (2026-12-04): v3.0.0 released.** Version lives only in `package.json` (build_app.sh reads it into Info.plist; `/api/version` → Settings footer). Keep `CHANGELOG.md` (user-facing, Keep-a-Changelog style) updated with every change. Release zip: `~/Desktop/LCDebugFeatures/LiveControl-v3.0.0.zip` = `LiveControl v3.0.0/{LiveControl.app, CHANGELOG.md, README.md, INSTALL.txt, Source/}` (Source excludes node_modules, the .app, canvases.json); made with `ditto -c -k --keepParent` from a temp folder.

## 2. File map

| File | Lines | Role |
|---|---|---|
| `server.js` | 262 | Express + `ws` server, REST API, broadcasts state, QR/connect endpoints, startup/shutdown |
| `ableton.js` | 741 | `AbletonBridge` class: Live connection, listeners, state object, transport, jumps, jump modes/queue, loops, auto-stop, guide tracks, lyrics build |
| `setlist.js` | 276 | Pure: `parseCuePoints` (cue names → songs/sections/markers), `mergeMetadata`, `findActiveSong`, `findActiveSection`, `formatTime` |
| `lyrics-parser.js` | 161 | Pure: `parseTrackName`, `parseLine`, `buildLyricsPayload` (beats, not seconds) |
| `storage.js` | ~220 | `setlist-meta.json` + `canvases.json` load/save (caches + one serialized write queue `queueWrite` + atomic tmp→rename); `sanitizeCanvas`, `listCanvases/getCanvas/saveCanvas/deleteCanvas` |
| `qr.js` | 61 | `qrSvg`, `qrTerminal` via `qrcode-generator` |
| `comms.js` | ~100 | Server `Comms` class: in-memory messages (last 150), roster, post/ack/clear, `cleanText` (see §9c) |
| `public/comms.js` / `comms.css` | ~560/~170 | Comms panel + corner notifications, loaded on index/canvas/lyrics; exposes `window.LCComms` |
| `test/comms.test.js` | | Comms class unit tests |
| `public/index.html` | 202 | Main UI markup (modals, header, setlist, performance view, queue bar, bottom transport) |
| `public/app.js` | 846 | Main UI logic |
| `public/style.css` | 622 | Main UI styles + 4 themes (`data-theme` = midnight/crimson/tape/mono) |
| `public/lyrics.html` / `lyrics.js` / `lyrics.css` | 54/386/115 | Standalone `/lyrics` page |
| `public/canvas.html` / `canvas.js` / `canvas.css` | ~110/~1000/~250 | `/canvas` page: user-built views (see §9b) |
| `test/canvas-store.test.js` | | storage tests for canvases (temp data dir) |
| `test/bridge.test.js` | | AbletonBridge against a fake Live (`bridge.ableton = { song: fake }`, real-time ticks at 600 BPM): SONG END, Stop After Song, STOP, queued jump, reconnect retry |
| `LiveControlApp.m` | 385 | macOS wrapper (AppKit/WebKit/CoreImage) |
| `build_app.sh` | 56 | Builds `LiveControl.app` (copies JS + node_modules + `node` binary, compiles .m with clang, ad-hoc codesign) |
| `setlist-meta.json` | 4 | Dev-mode metadata store (`{songs:{}, order:[]}`) |
| `test/lyrics-parser.test.js` | 74 | node:test unit tests |

## 3. Runtime architecture

```
Ableton Live ⇄ (UDP) ableton-js Remote Script ⇄ AbletonBridge (ableton.js)
                                                    │ onStateChange / onLyricsChange
                                               server.js broadcast() → all WS clients
Browser (app.js / lyrics.js) ← WS {type:"state"|"lyrics", payload}
Browser → REST POST /api/... → bridge methods
```

- One `AbletonBridge` instance; `server.js` constructs it with two callbacks that
  `broadcast()` `{type:"state"}` and `{type:"lyrics"}` to every open WS client.
- New WS connection immediately receives current `state` and `lyrics`.
- `bridge.start()` is called **after** `server.listen` succeeds. Errors only logged.
- ableton-js port files: `ableton-js-client.port` / `ableton-js-server.port`
  written relative to the **process cwd** (in the Mac app cwd = data dir).

### Units — IMPORTANT
- Internally (bridge `this.setlist`, cue `.raw.time`, sections, markers, loop ranges): **beats**.
- `state.setlist` sent to browsers (`_serializeSetlist`): **seconds**, converted with the
  *current* tempo only (`60/tempo`). Tempo changes inside the set are not modelled.
- `state.currentTime` = seconds, `state.currentBeat` = beats.
- Lyrics payload: **beats** throughout; lyrics page syncs off `state.currentBeat`.
- `state.loop.startTime/endTime` = seconds; `_loopBeatRange` = beats.

## 3b. Verified Live/ableton-js behaviour (tested against Live 12, 2026-12-03) — IMPORTANT

- **While STOPPED, setting `current_song_time` changes the reported value but Live's Play
  (`start_playing`) starts from the start marker and Continue (`continue_playing`) from the
  last stop point — both ignore it.** `song.start_time` (the start marker) IS settable and Play honours it.
  → LiveControl cues while stopped with `_cueStopped(beat)` (sets `start_time` + `current_song_time`)
  and `play()` sets `start_time = current_song_time` then `startPlaying()`.
- `cue.jump()` while stopped moves the start marker; while playing it is quantized (global quantization).
- Setting `current_song_time` while playing = immediate jump. `song.jumpBy()` is also immediate (not quantized).
- ableton-js `handleDisconnect` **clears all JS event listeners**; they must be re-added on every
  `connect`. Live-side listeners are keyed `nsid:prop` and survive a JS reconnect (re-add returns old id).
- ableton-js `start()` has no timeout by default: if Live isn't up it waits; Live's script writes
  `$TMPDIR/ableton-js-server.port`, which JS `watchFile`s (≈5 s poll) and then hands over its port.
- Remote Script polls its socket every 10 ms (Live.Base.Timer); position listener fires ~every 60 ms.
- Scratch test harness used: `/private/tmp/claude-501/s/569337379859/scratchpad/{harness,t_main,t_late,t_reconnect}.mjs`
  (may be gone after reboot). Pattern: import `ableton.js`, set `LIVECONTROL_DATA_DIR` to a scratch dir,
  drive `bridge.requestJump/play/stop`, read `bridge.state.currentBeat`. Only one ableton-js client
  can be connected at a time (the last one to start wins), so stop the app/server before testing.

## 4. Setlist parsing (`setlist.js` → `parseCuePoints(cuePoints, sectionClips)`)

Cue points sorted by `cue.raw.time`. For each name (trimmed):

1. Skip comments: starts with `//`, `*`, or `[STOP] SETSTOP;`.
2. `SONG END` / `>>> SONG END` (regex `^(?:>{3}\s*)?SONG\s+END\b`, i) → push to `currentSong.songEndMarkers`.
3. Stop marker (`isStopMarker`): `[stop]`, `stop`, contains `autostop`, contains `--- stop ---`, starts with `[stop]` → `currentSong.stopMarkers`.
4. `[NEXTMARKER]`/`nextmarker` (whitespace stripped) → `currentSong.startCue` (first one only).
5. Starts with `>` → section. Flags stripped from name: `+LOOP`, `+LOOPFULL` (must be at end to set `loopMode`), `+SKIP` (skipped), `+END` (startsEnd).
6. Otherwise → **new song**. Leading `.` means "end of previous song here" (adds a songEndMarker to previous song) and is stripped. `cleanName` strips `[...]` brackets.

Song object (internal): `{ id (randomUUID — changes every reload!), name, time, orderKey: "name@time.toFixed(3)", cueObject, startCue:{time,cueObject}, sections[], stopMarkers[], songEndMarkers[], notes, color, excluded, songEndTime, endTime, duration, displayEndTime, durationWithoutEnd }`.

Section: `{ id, name, loopMode: "LOOP"|"LOOPFULL"|null, skipped, startsEnd, time, cueObject }`.

Then:
- **Section clips** (from tracks named `Sections` or containing `+SECTIONS`): added to the latest song with `time <= clip.time`, unless a locator section already exists at that beat. `cueObject: null` → jumps use `current_song_time`.
- Sections sorted; everything at/after a `+END` section becomes `skipped`.
- `endTime = first stopMarker > song.time ?? first songEndMarker ?? next song's time ?? null`.
  NOTE: "next song" = next in chronological order at parse time. Last song with no markers → `endTime/duration = null`.
- `+END` → `displayEndTime/durationWithoutEnd` cut at that section.

`mergeMetadata(setlist, meta)`: notes/color/excluded keyed by **song name** (duplicate titles share metadata). Order applied by `orderKey`, falling back to name (legacy), unknown → 9999.

`findActiveSong`/`findActiveSection`: last item whose `time <= currentTime` (assumes array sorted by time). Bridge passes a chronologically-sorted copy for songs.

## 5. AbletonBridge (`ableton.js`) — key members

State fields broadcast: `connected, isPlaying, tempo, currentTime, currentBeat, signatureNumerator/Denominator, activeSongIndex, activeSectionIndex, setlist, jumpMode, pendingJump, stopAfterSong, projectName, setlistName, loop`.

`activeSongIndex` is an index into **display order** (`this.setlist`, which may be user-reordered); found via chronological sort then `indexOf`.

Private flags: `_firedStops`/`_firedSongEnds` (Set of `time.toFixed(4)`), `_lastSeenTime`, `_currentBeatTime`, `_loopBeatRange`, `_loopAwaitingReturn`, `_loopJumpPending` (not initialised in ctor), `_suppressedLoopCueId`, `_listenersAttached`, `_parkedBeat`, `_stopHandling`, `_liveLoopKey`, `_liveLoopOk`, `_liveLoopChain`, `_jumpGuideCueId`, `guideTracks`, `pendingJump`.

### Lifecycle
- `start()`: registers `connect`/`disconnect`/`error` handlers, then loops `await ableton.start()` (retry every 3 s if the client itself throws). Works when LiveControl starts before Live.
- `connect` → `_connectSeq++` → `_onConnect(seq)`: reads tempo/is_playing/name/current_song_time/signature/`clip_trigger_quantization`, `_loadSetlist({strict:true})` (throws on timeout instead of yielding an empty setlist), fills state, `_attachListeners()` (once per connection via `_listenersSeq`; first clears ableton-js `eventListeners` so a retry can't double-register): `is_playing`, `tempo`, `signature_*`, `current_song_time`, `clip_trigger_quantization`. Re-applies Live loop. On error retries (1→3 s backoff) **for as long as that connection lasts** — Live's script connects while a set is still loading (requests time out after 2 s).
- Live set change / relaunch: script sends `disconnect`, new instance sends `connect` (to the port in `$TMPDIR/ableton-js-client.port`) during set load.
- `disconnect` → `_connectSeq++`, clears scheduled jump, state.connected=false, isPlaying=false, broadcast.
- `_loadSetlist()`: clears storage cache, reads `cue_points` + `tracks`; classifies tracks by name: `+LYRICS`, `Sections`/`+SECTIONS`, `+LOOPGUIDE`, `+JUMPGUIDE`; reads `arrangement_clips` for lyrics/sections tracks; parses; loads meta settings (`jumpMode`, `stopAfterSong`, `setlistName`); merges meta; builds lyrics (fires lyrics broadcast).

### Per-tick (`current_song_time` listener)
`_updateActivePosition(beat)` → active song/section, clears `_jumpGuideCueId` when target reached, `_syncCueLoop`, `_syncGuideTracks`. Then `_checkAutoStop(beat)`, then `_throttledBroadcast()` (≤ every 100 ms).

### `_checkAutoStop(currentTime)` order of operations
1. `jumped` = moved back > 0.5 beat or forward > `JUMP_DETECT_BEATS` (2). Backwards → un-fire stop/song-end keys ≥ current.
2. Software loop fallback (only when `!_liveLoopOk`): crossing loop end → `_moveTo(loopStart + overshoot, "now")`.
3. Return if not playing.
4. Pending jump: compute `_pendingJumpBoundary(current)` and `_scheduleJump(boundary, …)` (timer lands it on the boundary); re-arm any scheduled jump.
5. Return if `jumped` (a jump never fires markers it skipped over). 50 ms throttle.
6. `[STOP]` markers crossed (unless a scheduled jump is at that beat) → `_handleStopMarker(song)`: stop, then `_cueStopped(next song target)` — next song in **display order**, non-excluded.
7. `SONG END` crossed → **never stops**; `_moveTo(next display-order song, "quantized")`. Last song: just keeps playing.
8. (Stop After Song is scheduled in step 4 and has a crossing fallback before STOP/SONG END checks; while it is on, SONG END does not jump.)

### Stop After Song (one-shot, session-only — revised 2026-12-03)
- Toggle `setStopAfterSong(bool)`; **not persisted** (ignored in meta on load).
- While on: `_songEndAt(beat)` = earliest of the current song's STOP markers, SONG END markers, next song start (chronological) → `_scheduleStop(end)` timer (same lead/re-arm scheme as jumps; `_scheduledStop`, cleared on stop/disconnect/toggle off).
- Fires `_stopAtSongEnd(song, reason)` (also used for STOP markers; mutex `_stopHandling`): stop → **toggle switched off** → cue queued jump target (`_resolvePending`) if any, else next display-order non-excluded song (`_cueStopped`).
- A queued jump whose boundary equals the stop boundary is not scheduled; the stop wins and cues it.

### Transport
- `play()`: if not playing, read `current_song_time`, set `start_time` to it, `startPlaying()` → always resumes/starts exactly at the playhead (incl. positions cued while stopped).
- `stop()` clears scheduled jump. `continuePlaying/jumpToNextCue/jumpToPrevCue` → direct ableton-js.
- `setTempo` clamps 20–999.

### Jumps (all movement goes through `_moveTo`)
- Targets: `_songTarget(song)` → NEXTMARKER, else first playable section if first is skipped, else song cue. `_sectionTarget(section)`. Shape `{beat, cue}`; `cue` null for `+SECTIONS` clip sections.
- `_moveTo(target, how, overshoot)`: clears scheduled jump. Stopped → `_cueStopped(beat)`. `"quantized"` → `cue.jump()` if a locator cue exists, else schedule at next quantum (`quantumBeats(launchQuantization, sig)`). `"now"`/`"at"` → set `current_song_time = beat + overshoot`.
- Scheduler: `_scheduleJump(atBeat, action)`, `_armScheduledJump()` (setTimeout from `_estimatedBeat()`, fired `JUMP_LEAD_MS`=12 ms early, re-armed every tick), `_fireScheduledJump()` passes `late` beats so the target keeps musical alignment. Measured accuracy ≈ 0.03 beat.
- `jumpToBeat(beat)` (lyrics taps) → `_moveTo(…, "now")`.
- `requestJump(type, songId, sectionId)` — entry point for UI jumps:
  - **stopped (any mode)** → clear pending, `_moveTo(target, "now")` = cue it so Play starts there.
  - `quantized` → `_moveTo(target, "quantized")`.
  - otherwise store `pendingJump` → `state.pendingJump`; executed by the scheduler on the boundary (`end-of-section`, `end-of-song`, `dynamic`), on Stop in `manual`, or via commit (`"quantized"`/`"now"`); cancel clears it + scheduled job.
- `_setJumpGuide(song, section)` sets `_jumpGuideCueId` unless it's the next section.

### Loops
- `setLoop(songId, sectionId|null)` (manual): range = section → next section/endTime; whole-song = startCue → **first section's time** (or endTime) — i.e. "song loop" with sections only loops the intro portion.
- Cue loops (`+LOOP`/`+LOOPFULL`): `_syncCueLoop` auto-creates `state.loop {source:"cue"}` when the playhead enters such a section; clears when leaving. Manual loop overrides cue loops. `clearLoop` on a cue loop suppresses that section until the playhead leaves it. LOOP vs LOOPFULL currently behave the same (mode is only reported).
- `_applyLiveLoop(range)`: serialized chain; writes `loop_start`, `loop_length`, `loop=true`, reads back to confirm (2 attempts) → `_liveLoopOk`. If not confirmed, the software loop jump in `_checkAutoStop` covers it.

### Guide tracks (`_syncGuideTracks()`, no args)
Track activator ("speaker") via `mute`. Loop active (any `state.loop`) → only `+LOOPGUIDE` on; `+GUIDE` and `+JUMPGUIDE` off. No loop → `+GUIDE` on, `+LOOPGUIDE` off, `+JUMPGUIDE` on only while `_jumpGuideCueId` set. `+GUIDE` regex `/\+GUIDE\b/i` doesn't match `+LOOPGUIDE`/`+JUMPGUIDE`. `lastMute` cache (reset on reload).

### Meta
`updateSongMeta`, `reorderSetlist(ids)` (must contain every song id exactly once), `setJumpMode`, `setStopAfterSong`, `setSetlistName` (trim, max 80) → persisted via `storage.setSetting`.

### 2026-12-04 additions (F3)
- **+LOOP / +LOOPFULL** (setlist.js `LOOP_FLAG`, `NAME_FLAGS`, `loopModeOf`): matched as a word anywhere in song *and* section names (and section clips), stripped from names. Songs now have `loopMode` (serialized too).
- Bridge `_cueAt(song, sectionIndex)` → region of the current marker: section → next section/song end; song (before first section or no sections) → `startCue.time`..first section/song end (same region as `setLoop(songId, null)`). `_syncCueLoop` engages a `source:"cue"` loop (`state.loop.cueId`) for any marker with loopMode; `clearLoop` suppresses that cue (`_suppressedLoopCueId`) until the playhead leaves its region.
- Transport: Prev | Play | Loop | Next (Font Awesome `fa-backward-step/play/stop/repeat/forward-step`); reload removed → header ⚙ **Settings** menu (`#settings-btn`/`#settings-menu`, reuses `.theme-menu` styles): Reload setlist (`/api/reload`, toast), [phones: Lyrics, Canvas, Connect a device], Theme. Old `#theme-btn/#theme-menu/#btn-reload` gone.
- **Font Awesome 7.3.1 Free vendored** at `public/vendor/fontawesome/{css/all.min.css,webfonts/*.woff2}` (works offline at venues; licence: icons CC BY 4.0, fonts OFL, code MIT). Loaded on index.html only so far (canvas/lyrics still use inline SVGs). `.hidden` is `!important`, so it beats FA's `display`.
- `autoLoopMark(item)` in app.js: dim `fa-repeat` after song/section names with loopMode.

### 2026-12-04 menu bar + performance lyrics (F4)
- Header right = `#sas-pill` (shown while Stop After Song armed; click cancels) + `nav.menubar` with `.mb-item`s in the user's order **Comms • Settings • Mixer • Canvas • Lyrics • Performance** + conn status. Borderless by request ("no borders on the buttons"): hover/active = bg only. ≤760px labels hidden (icons only). Performance keeps its label, `aria-pressed` highlights it.
- `#settings-menu` (fixed, positioned under `#settings-btn` in `setSettingsOpen`): Playback (`#jump-mode` select, `#stop-after-song` checkbox styled as `.switch`), Reload (`#settings-reload`), Connect a device (`#qr-btn`, same id → existing QR modal handler), Theme grid. Ids unchanged so `updateJumpControls` etc. still work.
- **Mixer (built 2026-12-04)** = `/mixer` page (`public/mixer.{html,css,js}`), menubar link. Monitor-only by design (user: "should only control the send to the return channel for in ear monitor outputs … no issues with FOH"):
  - Returns whose name contains `+RETURN` are the in-ear mixes (user's set: `A-IEM`). Only sends *into those* are exposed or settable: `bridge.setMonitorSend` rejects any other return index; no volumes/pans/master. Endpoints `GET /api/mixer`, `POST /api/mixer/send {track, returnIndex, value}` (both under the 503 Live guard).
  - Tracks: every track except SECTIONS / +LYRICS. All guide tracks (+GUIDE/+LOOPGUIDE/+JUMPGUIDE; user's CUES + LOOP CUES) are **one "Guide" strip** (key `guide`, `members`), which sets every member send together. Names strip only LiveControl tags (the set has genuinely duplicate names e.g. two "PERC C").
  - Readouts/scale use Live's own `str_for_value` on the send param (dB). Value listeners on every send → `{type:"mixer"}` WS events, so changes in Live/other devices sync; `_resetMixer()` on reload/reconnect/disconnect unsubscribes and tells pages to refetch.
  - UI: console of vertical strips + dB gutter (≥641px), horizontal rows on phones. Custom fader is **relative drag** (no jump on tap; Shift = fine), arrow keys work. Per-device: chosen mix + Lock in localStorage.
  - Tests: `test/bridge.test.js` mixer test; scratchpad `pw/mixer.mjs` (14 checks).
- Performance view lyrics: app.js now handles the `lyrics` WS message (`setLyrics`); `updatePerformanceLyrics()` runs in `positionLoop` only in performance mode: lines of the active song's entry (`songId`) in the track chosen on /lyrics (`localStorage lc-lyrics-track`) else first; track delay applied while playing; "• • •" before first line / in gaps ≥4 beats; next line dim below; `.has-lyrics` shrinks title/spacing. Hidden for songs without lyrics.
- Playwright: scratchpad `pw/menubar.mjs` (mocked WS state + lyrics, 27 checks). `pw/transport.mjs` phone-only check is obsolete.

### 2026-12-04 note markers (F5)
- setlist.js: cue `^!!\s*(.*?)\s*(?:!!)?$` → `song.noteMarkers[] {id,text,time,cueObject}` (song the note falls in; notes before the first song go to the first song). Checked **before** stop/section/song parsing — previously "!! TUNE DOWN !!" in the user's test set was parsed as a *song* (affected SONG END targets).
- Bridge `_updateNotes(chronological, index, beat)` (called from `_updateActivePosition`): `state.activeNote` = last note of the active song with lastMarker ≤ note.time ≤ beat (lastMarker = latest song/section start ≤ beat) → visible until the next marker; `state.upcomingNote` = first note of this or the next chronological song within `NOTE_LOOKAHEAD_BARS` (16) bars. Both `{id,text,time(seconds)}`. Songs serialize `noteMarkers` (seconds).
- app.js `updateNotes()` (every frame): `#note-banner` above the progress bar (yellow = active, translucent = "Note ahead · in N bars"), `#performance-note` in performance view (banner hidden there), `.note-item` rows interleaved by time among `.section-item`s (different class → section index code unaffected), `.active-note` highlight. Canvas widget type `note`.
- Playwright: scratchpad `pw/notes.mjs` (12 checks), `pw/gapnotes.mjs` (14).
- **Revised after user feedback (same day):** the user's real marker is `!! TUNE DOWN !!  +LOOP` and was previously (as a "song") their looping transition between press[1] (SONG END) and the next song. Now:
  - flags after the closing `!!` are parsed (`loopMode`), text is clean.
  - **gap notes** (`note.time >= song.endTime && < next chrono song`) serialize `gap:true` + `end` (region end, seconds) and render as **their own top-level rows** (`.note-item.gap-note`) after their song (move with it on reorder). Tap = `/api/jump/note/:id` (cue when stopped, confirm modal + quantized jump while playing). While a gap note is active, `activeGapNote()` makes the song before it inactive and the performance view says "Between songs"; the Loop button posts `{noteId}` → `bridge.setNoteLoop` (manual loop of `_noteRegion`: note → next marker).
  - `+LOOP` notes auto-loop their region via `_cueAt` (only +LOOP notes split regions, so a plain note never breaks a section loop). Unlooping (cue or manual) suppresses re-engage until the region is left.
  - **SONG END → transition note**: if the next display song is also the next chronological song and notes sit between the SONG END and it, SONG END jumps (quantized) to the first such note instead of the song. STOP / Stop After Song still cue the next song.

## 6. REST API (server.js)

All return `{ok:true,...}` / `{ok:false,error}`; exceptions inside `wrap()` → 500 with message.

| Method/Path | Body | Bridge call |
|---|---|---|
| GET `/api/state` | | `bridge.state` |
| GET `/api/connect` | | LAN urls (en0 & private ranges first) |
| GET `/api/connect/qr.svg?i=N` | | SVG QR |
| POST `/api/play` `/api/stop` `/api/continue` `/api/next-cue` `/api/prev-cue` | | transport |
| POST `/api/tempo` | `{bpm}` | `setTempo` |
| POST `/api/jump/song/:songId` | | `requestJump("song")` |
| POST `/api/jump/section/:songId/:sectionId` | | `requestJump("section")` |
| POST `/api/jump/time` | `{beat}` | `jumpToBeat` (bypasses jump mode) |
| POST `/api/jump-mode` | `{mode}` | `setJumpMode` |
| POST `/api/jump/commit` | `{quantized}` | `commitPendingJump` |
| POST `/api/jump/cancel` | | `cancelPendingJump` |
| POST `/api/settings/stop-after-song` | `{enabled}` | |
| POST `/api/settings/setlist-name` | `{name}` | |
| POST `/api/reload` | | `reloadSetlist` (new UUIDs for every song/section!) |
| POST `/api/loop` | `{songId, sectionId}` or `{active:false}` | `setLoop` / `clearLoop` |
| POST `/api/song/:id/notes` `/color` `/exclude` | `{notes}` / `{color}` / `{excluded}` | `storage.setSongMeta(song.name, …)` + `updateSongMeta` |
| POST `/api/setlist/reorder` | `{order:[ids]}` | `reorderSetlist` + `saveOrder([{key: orderKey}])` |

Canvases: `GET/POST /api/canvases`, `GET/PUT/DELETE /api/canvases/:id` → storage; each change broadcasts WS `{type:"canvas", payload:{id, canvas|null}}`. Bad input → 400 (sanitizeCanvas throws). JSON body limit raised to 1 MB.

Static: `public/`, plus `GET /lyrics` → `lyrics.html`, `GET /canvas` → `canvas.html`. Unknown `/api/*` → 404 JSON.
Env: `PORT` (default 3000; Mac app uses 0 = random), `PORT_FILE` (server writes actual port), `LIVECONTROL_DATA_DIR` (meta file location; default = project dir).

## 7. Storage (`storage.js`)

File: `$LIVECONTROL_DATA_DIR/setlist-meta.json` (Mac app: `~/Library/Application Support/LiveControl/`).
Shape: `{ songs: {[songName]: {notes, color, excluded}}, order: [{key: orderKey}] | [name], settings: {jumpMode, stopAfterSong, setlistName} }`.
`loadMeta` caches; `clearCache` called at every setlist load. Writes go through `writeQueue` and tmp+rename.

## 8. Frontend — `public/app.js`

- Global `state` mirrors server state; `applyState` merges WS payloads.
- If `!state.connected` → shows connection overlay, hides `#app`, returns early.
- Re-renders the whole setlist (`renderSetlist`) only when `JSON.stringify(state.setlist)` changes or on first connect; otherwise `updateSetlistActive` toggles classes.
- `playedSections` (Set of section ids) cleared when active song changes.
- Position display: `livePosition()` extrapolates beats between 100 ms broadcasts (cap 0.5 s); `positionLoop` RAF updates bar.beat, timecode and visual metronome.
- Progress: header bar (`#progress-fill`) + per-song-row fill + per-section fills; uses `songDuration = displayDuration ?? duration`.
- Performance view (`#performance-view`, toggled by `.performance-mode` on `#app`): song, section, loop badge, section progress, next section, remaining, tempo. "UP NEXT" shows literal "Next song" when no next section (doesn't name it).
- Countdown overlay: last 4 beats (of an 8-beat window, assumes 4/4) before next marker; only while playing.
- Loop UI: `#btn-loop` toggles; marks `.looping-section`/`.looping-song` with a LOOP badge.
- Song row click: if expanded → collapse; if active → expand (shows Notes/Color/Skip actions); if **stopped** → jump immediately, no modal; else confirm modal → `POST /api/jump/song/:id` (and sets expandedSongId).
- Section click → `POST /api/jump/section/...` directly (no confirm).
- Collapse state per song in `localStorage['lc-collapsed']` keyed by `orderKey`. Theme in `localStorage['lc-theme']`.
- Excluded songs are filtered out of the rendered list entirely (so the "Include" button is never reachable from the UI once skipped — only via API/meta file).
- Drag reorder: pointer events on `.drag-handle`, builds full id order from `state.setlist`, posts reorder.
- Keyboard: Space play/stop, ←/→ prev/next cue (ignored in INPUT/TEXTAREA; note SELECT not excluded).
- Tempo click → `prompt()`; setlist name click → `prompt()`.
- QR modal: fetches `/api/connect`, shows `/api/connect/qr.svg?i=`.
- Colors offered: '', red, orange, yellow, green, teal, blue, purple, pink.
- `api()` helper shows a toast on failure.

## 9. Frontend — `/lyrics` (`public/lyrics.js`)

- Same WS; consumes `state` (position) and `lyrics` (payload). Theme from `lc-theme`.
- Per-device localStorage: `lc-lyrics-track`, `lc-lyrics-locked`, `lc-lyrics-size`. `?track=Name` URL param overrides.
- `frame()` RAF: beat = extrapolated beat − track delay (delay only while playing); `ensureRendered` picks the song whose `start <= beat` (in that track's songs, which exclude songs with no items) and rebuilds DOM when key `lyricsVersion|track.id|songId` changes.
- Timeline = lines + spacer "bubble" elements for gaps ≥ 4 beats; `activeIndex` = last timeline item with start ≤ beat; `updateCursor` sets classes/`--d`/`--progress`, highlights current section header, `scrollTo` via translateY (`[top]`/`[top+N]` anchors near top, otherwise centre).
- Taps (unless locked): section header → jump/section, title → jump/song, line → `/api/jump/time {beat}`.
- `buildLyricsPayload`: assigns each line to the latest song with `start <= line.start` (chronological), song `end` = next song time; interleaves section headers using `lineAfterSection` (more-than-half rule, `[<]`/`[>]` override); track id = `${index}:${name}`.

## 9b. Canvas page (`public/canvas.js`) — added 2026-12-03

- Canvas model: `{ id, name, columns(2–48), rows(2–48), locked, widgets:[{id,type,x,y,w,h,options}], createdAt, updatedAt }`. Limits: 100 canvases, 200 widgets, options ≤ 8 KB each. Stored in `$LIVECONTROL_DATA_DIR/canvases.json` (unreadable file is renamed `.corrupt-<ts>`, never overwritten).
- Page state: `canvases` (list), `current` (edited in place), `editing`, `instances` [{widget, frame, inst}]. `?id=` selects, `?kiosk=1` hides toolbar; last-used id in `localStorage['lc-canvas-id']` is only a preference — data is host-only.
- Save: `markDirty()` → debounce 500 ms → `flushSave()` PUT; `editVersion` detects edits during a save; failures retry every 3 s; beforeunload warns. Remote `canvas` WS messages replace `current` only when not dirty/saving/dragging; own echoes skipped by `updatedAt`. On WS reconnect, canvases re-fetched.
- Rendering: CSS grid `--cols/--rows`; widget frame `.cv-w` with `grid-column/row` from x,y,w,h; edit mode adds explicitly-placed `.cv-cell`s, resize handle, type tag. One RAF loop builds `makeContext()` (extrapolated beat/seconds, song/section/next, songEnd/sectionEnd in **seconds**) and calls each `inst.update(ctx)`.
- `Fitter` auto-sizes text to its box (binary search), refits on ResizeObserver/text-length change/fonts ready; dimmed ≤2-char placeholders shown at 35%.
- `WIDGETS` registry: `{ name, group, desc, size:[w,h], kind?, defaults, fields:[{key,type:text|textarea|check|select,label,choices}], create(body, liveWidget, frame) → {update(ctx), destroy?} }`. Factories: `button()`, `textWidget()`, `progressWidget()`. Types: play, stop, loop, prev-cue, next-cue, prev-song, next-song, song, section, next, notes, setlist, song-progress, section-progress, remaining, metronome, position, tempo, clock, lyrics, loop-indicator, status, text. Unknown types render a placeholder (forward compatible).
- Actions are blocked by `canAct()` (editing or `current.locked`). Prev/next song & setlist taps confirm while playing; when stopped they cue immediately (matches bug-5 behaviour).
- Lyrics widget: `lyricAt()` flattens a track's lines (cached `track._lines`), applies track delay, shows "• • •" in gaps ≥ 4 beats.
- Uses in-page `dialog()` instead of prompt/confirm (those don't work in the Mac app's WKWebView — no WKUIDelegate). Templates in `TEMPLATES`.
- Browser test harness: Playwright installed in scratchpad `pw/` (`ui.mjs` end-to-end, two "devices"); server run with `LIVECONTROL_DATA_DIR=<scratch> PORT=3999`. Restart the server after wiping its data dir (canvas cache is in memory).

## 9c. Comms — added 2026-12-04

- Server: `comms.js` `Comms(send)`; `server.js` gives it `broadcast(data, {comms:true})`. WS sockets connecting to path **`/comms`** get `ws.isComms=true`: they receive only comms events and the main sockets never get them (no extra state traffic). Inbound on /comms: only `comms-hello {name, clientId}` (≤2 KB). Roster = unique names (accent-insensitive) of /comms sockets.
- Message: `{ id, from, fromId, to(""=everyone), text(≤200), category, urgent, ts, acks:[{name, clientId, ts}] }`. Memory only (lost on restart). Categories: stop, mix, monitors, drums, guitar, bass, mic, signal, security, general, text.
- REST: GET /api/comms, GET /api/comms/tracks (`bridge.trackNames`, built in `_loadSetlist`: non guide/sections/lyrics tracks, `+FLAG` and `[..]` stripped, deduped), POST /api/comms, POST /api/comms/:id/ack, DELETE /api/comms.
- Client `public/comms.js` (IIFE → `window.LCComms {open, presets, send, sendPreset, onChange, messages, visibleMessages, me, categoryColor}`): own socket to /comms. Catalogue `CATEGORIES` → flat `PRESETS` (key `cat:text`; text prefixed `Cat: ` unless generic/general/security). Device identity in localStorage `lc-comms-*` (id, name, notify, seeAll, sound, to, seen[≤300]).
- Notify rule: not mine, `forMe` (to empty | to==my name | seeAll), not seen/acked by me, < 10 min old, notify on. Cards top-right `.cm-stack`; urgent: red/pulse/vibrate(+beep if enabled), sticky until any ack, kept above routine cards; routine auto-hide 25 s. Sender gets a "X: got it" flash.
- Panel: views home/cat/mix/type/log/settings/me with back stack; `refresh()` (live events) redraws chrome only + log body — never wipes typed text. Urgent tiles = press-and-hold 0.9 s (`bindHold`, pointer + Enter/Space).
- Pages: `[data-comms-open]` buttons (index header + connection overlay, canvas bar, lyrics bar); if none exists a floating `.cm-fab` is injected. comms.js must load **before** canvas.js (canvas registers `comms-open`, `comms-quick`, `comms-feed` widgets only if `window.LCComms`). `button()` factory now accepts group/defaults/fields and passes `w` to label/icon fns.
- Browser test: scratchpad `pw/comms.mjs` (2 devices: tablet main page + phone lyrics page, 17 checks) and `pw/comms-canvas.mjs`; run the server with `TMPDIR=<scratch>/fakelive/` so it can't steal Live from the running app.

## 10. macOS app (`LiveControlApp.m`)

- On launch: window with WKWebView, status-bar item + popover, `startServer`.
- `startServer`: runs bundled `Resources/node` with `Resources/LiveControl/server.js`; cwd & `LIVECONTROL_DATA_DIR` = `~/Library/Application Support/LiveControl`; `PORT=0`; `PORT_FILE=<data>/server.port`; stdout/stderr → /dev/null (no logs anywhere!).
- Polls port file every 0.4 s; once found loads `http://127.0.0.1:<port>` in the web view.
- Popover: status dot/label, QR (CoreImage) of `http://<en0 or first non-loopback IPv4>:<port>`, copy buttons, gear menu (show/hide window, quit). Its IP choice logic differs from server's `lanAddresses()` (no private-range preference).
- Random port each launch → phone URLs/QR change every launch.
- `applicationWillTerminate` terminates the node task.

## 11. Build (`build_app.sh`)

Copies all top-level `*.js` + `public` + `node_modules` + the first **self-contained** node (see §0 gotchas) into the bundle, builds an .icns from `icon.png`, compiles with `clang -fobjc-arc -fmodules` (macOS 13+), writes Info.plist (CFBundleShortVersionString **2.0.0** vs package.json 2.2.0), clears xattrs (`/usr/bin/xattr`), ad-hoc codesigns, then **smoke-tests** the bundled server (fails the build if it doesn't serve). Install: move the /Applications copy to `~/Desktop/LCDebugFeatures/Old Versions/`, then `ditto`.

## 12. Suspicious spots noticed during study (UNVERIFIED — not yet confirmed as bugs)

Use these as leads when the user reports symptoms.

1. **Song/section IDs are random UUIDs regenerated on every reload/reconnect** — any open client holding old ids (open modals, pending jump, loop state `songId/sectionId`, `pendingJump`) breaks after `↺`. `state.loop` and `pendingJump` are not cleared/remapped on reload.
2. ~~jumpToSong target/targetTime mismatch~~ — FIXED by `_songTarget` (2026-12-03).
3. ~~STOP vs SONG END next-song order mismatch~~ — FIXED, both use display order (2026-12-03).
4. Stop marker search in `_checkAutoStop` ignores excluded songs only for the "next" target, not for firing; `stopAfterSong` loop also fires for excluded songs.
5. `_checkAutoStop` 50 ms throttle: on a skipped tick `_lastSeenTime` is restored — but the backwards-jump un-fire step already ran with the new time.
6. ~~ctor stopAfterSong/_loopJumpPending uninitialised~~ — FIXED.
6b. A cue named like `!! TUNE DOWN !!` (user's set) is parsed as a song — no syntax for "notes" locators.
6c. STOP-marker detection is still tick-based (fires ≤ ~60 ms after the marker); could use the scheduler.
7. Times sent to the browser use a single current tempo → wrong song positions/durations for sets with tempo automation; changing tempo shifts every displayed time.
8. Metadata keyed by song **name** → duplicate-title songs share notes/color/excluded (order handles duplicates, meta doesn't).
9. Excluded songs disappear from the UI with no way to re-include them from the UI.
10. Whole-song loop (`setLoop` without section) ends at the **first section**, not the song end.
11. `findActiveSong` uses song cue time, so lead-in before NEXTMARKER counts as that song (probably intended); time before the first song → index -1.
12. Frontend countdown assumes 4/4 (8 beats = 2 bars) regardless of time signature.
13. Performance view "UP NEXT" says the literal text "Next song" instead of the next song's name; remaining time uses section end when no next section.
14. `collapse-all` click counts excluded songs, label logic doesn't.
15. Keyboard shortcuts fire while a `<select>` (jump mode / qr address) has focus.
16. Lyrics `buildLyricsPayload` song `end` ignores stop/song-end markers (uses next song's time); lines before the first song go to song 0.
17. Mac app: server logs discarded (/dev/null); random port each launch; IP chooser differs from server's.
18. Server `wrap()` returns 500 for user errors thrown by bridge (e.g. "Song not found").
19. `api/song/:id/*` look up by id in `bridge.setlist` — stale ids after reload → "Song not found".
20. index.html has comment "Confirm jump modal" above the QR modal (cosmetic).
21. Mac app WKWebView has no `uiDelegate`, so `prompt()`/`confirm()`/`alert()` in app.js (tempo, setlist rename) likely do nothing inside LiveControl.app. Canvas page avoids them.

## 13. Bug log

(Record user-reported bugs, root cause, and fix here as they're worked on.)

| # | Reported symptom | Root cause | Fix / files | Status |
|---|---|---|---|---|
| 1 | Loop on should turn `+GUIDE` off; `+LOOPGUIDE` the only guide audible | `+GUIDE` not recognised; LOOPGUIDE only unmuted when the looped section was the active one | `_loadSetlist` adds mode "guide"; `_syncGuideTracks()` driven by loop state (ableton.js) | Fixed, verified live |
| 2 | SONG END must not pause, STOP must | User's saved `stopAfterSong: true` stopped at every SONG END | SONG END never stops (jumps to next display-order song, quantized); stop-after-song only applies to songs without SONG END; jump detection stops forward jumps firing STOPs | Fixed, verified live |
| 3 | Resume after a song pauses went back to session start | Live ignores `current_song_time` set while stopped; Play uses start marker | `play()` sets `start_time` = playhead then Play; `_handleStopMarker` cues next song via `_cueStopped` | Fixed, verified live |
| 4 | `+SECTIONS` + locators: section jumps immediate, not quantized; jumping while paused played wrong place | Clip sections have no cue → `current_song_time` set immediately; queued jumps fired after the boundary (cue jumps a bar late); stopped-position bug as #3 | `_moveTo` + scheduler (quantized clip jumps at next quantum; queued jumps timed to the boundary); stopped → `_cueStopped` | Fixed, verified live (±0.03 beat) |
| 5 | Clicking a song while paused should cue it immediately | Non-quantized modes queued the jump forever while stopped; confirm modal; #3 | `requestJump` cues immediately when stopped in every mode; app.js skips modal when stopped | Fixed, verified live |
| 6 | Must open Live first / be in a project | ableton-js clears listeners on disconnect but bridge attached them once → frozen UI after Live restart / set change; no retry if initial load failed | `_attachListeners()` per connection, `_connectSeq`, `_onConnect` retries, `start()` retry loop | Fixed; late-start + reconnect simulated & verified |
| 7 | "Have to open LiveControl before the session" is back | Installed `/Applications/LiveControl.app` was a Nov 8 build (no fixes) and `build_app.sh` failed on this Mac (Python xattr) so it never updated; also real weaknesses: on reconnect during set load `_loadSetlist` swallowed timeouts → connected with empty setlist, retries capped at 30, possible duplicate listeners | strict load + unlimited retry + clean listener attach (ableton.js); build_app.sh uses /usr/bin/xattr; rebuilt app | Fixed; fake-Live test; Live-first start verified live; Live relaunch not tested live (user was playing) |
| 8 | Stop After Song ignored at SONG END; should switch off after stopping | Earlier fix exempted SONG END songs; setting persisted | One-shot session-only toggle, timed stop at earliest song end, auto-off, cues next/queued | Fixed; test/bridge.test.js (fake Live) |
| 9 | New app build: "LiveControl failed to start" | build_app.sh copied `command -v node` = Homebrew's dylib-linked node | pick a self-contained node, fail the build otherwise; boot-test the bundle before installing | Fixed; installed app launched and connected to Live |
| 10 | Comms build: bundled server missing `comms.js` (caught by boot test before install) | build_app.sh copied a hard-coded file list | copies `*.js`; build now runs a smoke test (bundled node starts server with Live hidden, GET / and /api/state) and fails otherwise | Fixed |
| F1 | Feature: Customised View (Canvas) | — | New `/canvas` page + `canvases.json` host storage + `/api/canvases` + WS `canvas` broadcast; header link | Done, browser-tested (Playwright, 2 devices) + unit tests |
| 11 | Any Live command (Play/Stop/Next/Reload…) while Live is disconnected crashed the whole server | ableton-js `sendCommand` does `this.sendRaw(...).finally(startTimeout)`; `sendRaw` rejects when not started → unhandled rejection → Node exits | server: `LIVE_ROUTES` middleware answers 503 "Ableton Live isn't connected" when `!bridge.connected`; `process.on("unhandledRejection")` logs instead of exiting | Fixed; verified with curl + direct library call |
| 12 | Phone header overflowed (title/settings off-screen) | too many header items | ≤640px header buttons icon-only (`.vt-label` hidden); ≤480px Lyrics/Canvas/QR move into Settings (`.phone-only`) | Fixed; Playwright 390px check |
| 13 | `npm run build:app` failed at codesign: "resource fork, Finder information, or similar detritus not allowed" | the Desktop is file-provider synced and re-adds `com.apple.FinderInfo` to the bundle folder | build_app.sh now builds/signs in `mktemp -d`, verifies, then `ditto --noextattr --norsrc` to `LiveControl.app`; **install with `ditto --noextattr --norsrc`** too | Fixed; installed copy verifies |
| F3 | `+LOOP` on any marker + transport/settings update | — | see §4/§5/§8 notes (2026-12-04) | Done; unit + Playwright (mocked WS state via `page.routeWebSocket`) |
| F2 | Feature: Comms (crew/artist messages) | — | `comms.js` + `/comms` WS + `/api/comms*`; `public/comms.js/css` on all pages; My Mix pulls Live tracks; Canvas widgets | Done; unit tests + 2-device Playwright test; installed app verified with real set tracks |
| F4 | Menu bar (Comms • Settings • Mixer • Canvas • Lyrics • Performance), borderless; Settings panel; Mixer (now F6: `/mixer`); lyrics in performance view | — | see F4 notes | Done; Playwright (mocked state) |
| F5 | Note markers `!! … !!` | — | see F5 notes | Done; unit + Playwright |
