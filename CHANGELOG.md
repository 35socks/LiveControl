# Changelog

All notable changes to LiveControl. Versions follow [Semantic Versioning](https://semver.org).

---

## [4.0.0] — 2026-12-05

A new look modelled on AbleSet, a full bug audit, per-song tempo for song lengths, the Lyrics tagger and mixer level meters.

### 🎨 New look ("Stage" theme, now the default)
- **Setlist:** flat full-width rows. The playing song and section fill with the song's colour (green if it
  has none), with the progress sweep inside the row. Song colours show as a strip on the left edge,
  the collapse chevron has its own cell, and section names line up under song titles. Skipped / `+END`
  sections are hatched.
- **Menu bar:** plain text page links with the current page lit, full-height actions.
- **Transport:** equal cells, position + BPM on the left; Play and Loop turn green while active.
- **Performance view:** big title in the song's colour, info chips (BPM, signature, time left,
  section → next section, loop), a progress bar split into the song's sections, and
  "Next: <song> · N songs (time) left".
- **Mixer:** colour-blocked channel strips with round white knobs and a coloured value band.
- **Lyrics:** section names as pills, bolder lines.
- **Settings, dialogs, toggles:** iOS-style green switches, rounded popovers and buttons.
- **System fonts everywhere** instead of Google-hosted Space Mono / DM Sans: crisper, and no internet
  needed at a gig. Numbers use tabular figures.
- **Mac app:** the window and menu-bar popover are always dark. The popover has a big status icon,
  the QR code, an address panel and an "Open LiveControl" button.
- The old look is still available as **Midnight** (Settings → Theme), next to Crimson, Tape and Mono.
  Devices switch to Stage once; a theme picked after that is kept.

### 🎚 Song lengths in sets with tempo changes
- Each song's length is shown at its own tempo, not whatever tempo is playing right now (before, a
  178 BPM song showed 4:21 instead of 2:58 while a 121 BPM song played). LiveControl reads a song's
  tempo when it's first reached, then measures its real length while it plays (tempo automation
  included) and remembers it. Set totals and "ends ~" use the same lengths.
- The setlist no longer redraws itself on every tempo change.

### 💬 Comms and 🎛 Mixer redesign
- Comms now uses the app's look: flat header, From/To rows, solid colour tiles, a solid red SHOW STOP,
  transport-style tabs, and solid notification cards (urgent ones in red) without stripes or glow.
- Mixer: the level meter is now inside the fader slot (it lights up with the track's level) instead
  of a second bar beside it; the knob shows the send level. The knob no longer overlaps the value.

### 📱 Phones
- One ☰ menu at the right edge holds the pages and Comms (with a red dot for unread messages); no logo,
  so the title has room. Setlist rows are taller with no drag handles (reorder from a song's actions),
  the setlist header stays on one line, the mixer's side scroller is slimmer, Comms cards are compact.
- Canvases designed for a tablet (more than 6 columns) stack into one scrolling column on phones.

### 🔧 Fixes (code audit)
- Song/section/note ids are now stable across reloads, so a queued jump, a loop, an open notes/colour
  dialog or a phone's expanded song keep working after anyone presses Reload (or a lyrics write reloads).
- Setlist loads run one at a time (overlapping reloads duplicated lyric and guide tracks), and a failed
  reload keeps the last good setlist instead of emptying it mid-show.
- A loop on a song's last section is no longer broken by the set-order jump to the next song.
- When Live refuses its loop brackets, `+LOOP` markers now loop via the software fallback.
- Reordering while stopped no longer highlights the wrong song.
- A notes/colour save made while a reload was running could be lost; fixed in storage.
- Security: writes must come from LiveControl's own pages (JSON + matching Origin) and unknown host
  names are refused, so a web page open on a crew phone can't stop the show. WebSocket messages are
  capped at 8 KB, dead clients are dropped, slow clients skip frames.
- Input checks: setlist name, notes (≤ 4000 chars) and colours must be the right type; canvas ids must be
  short and URL-safe; oversized bodies get 413; user errors come back as 400 instead of 500.
- Setlist page: holding Space no longer toggles play 30×/s; shortcuts ignore menus, dialogs and Comms;
  a re-render during a drag no longer leaves the drag/auto-scroll stuck (and a reload mid-drag can't
  move the wrong song); queued-jump highlights update live; tapping a song while stopped shows its
  actions straight away; "Next" is right when the playing song is skipped.
- Canvas: Enter on Cancel in a dialog no longer confirms (e.g. "Delete canvas?"); Escape stays in the
  dialog; the settings panel follows edits that arrive after a reconnect.
- Mixer (page and canvas widgets) reloads its values after a Wi-Fi dropout.
- Lyrics tagger never silently switches to another track/song mid-tagging; Write is blocked with an
  explanation instead.
- Dark scrollbars and form controls on every page.

### ✨ New
- **Lyrics tagger** (`/lyrics/tag`, **Tag** on the Lyrics page). Paste a song's lyrics, play it in Live
  and hold Space for each line. The lines are written as clips on the `+LYRICS` track. Taps use
  Live's playhead in beats, so no audio upload, BPM or offset is needed and nothing drifts on tempo
  changes. Includes redo-a-line (jumps back two bars), undo, a "shift all lines" nudge, a confirm
  before replacing a song's existing clips, and **Restore previous lines**.
- Works on Live 12.1 (via a temporary Session clip, so the track needs one empty clip slot) and
  uses Live 12.2's direct arrangement clip creation when available.
- `GET /api/lyrics/lines`, `POST /api/lyrics/write`, `POST /api/lyrics/restore`.
- The tagger asks with an on-page box, not browser pop-ups (Enter = OK, Esc = Cancel).
- **Level meters in the monitor mixer** (and canvas Mixer widgets): a green→red bar beside each
  fader shows the track's output level in Live. Levels are read only while a mixer is open (~10/s
  while playing, one round at a time) over their own `/meters` WebSocket.

### 🔧 Fixes
- **Pop-ups now work in the Mac app window.** The app's built-in browser silently ignored
  confirmations and text prompts, so buttons that ask first did nothing there: Set tempo, Setlist name,
  Reset order and the tagger's Write / Restore. They now show as normal macOS dialogs.

---

## [3.4.0] — 2026-12-04

Built for sessions that hold your whole catalogue, where the set is chosen and reordered later.

### ✨ New
- **Playback follows the set order between songs too.** A song that simply runs into the next song
  in the arrangement (no `SONG END` / `[STOP]`) now goes on to the next song *of the set*, timed to
  land on the boundary, so reordered and skipped songs work without adding markers. After the last
  song of the set, playback stops instead of playing on into songs that aren't in it. When set order
  and arrangement order match, nothing changes.
- **Not in this set**: skipped songs now appear in a fold-out list at the bottom of the setlist with
  **Add** (to the end) and **Play next**. Before, a skipped song disappeared and couldn't be added back.
- **Play next**: in a song's actions, in the not-in-set list, and in the "Jump to song?" dialog
  (play it after the current song instead of jumping now).
- **Move up / down** buttons in a song's actions, for reordering without dragging.
- Dragging a song near the top/bottom of the list now scrolls it.
- **Reset order to Live's arrangement** in Settings (skipped songs stay skipped).
- A small ↪ marks songs the set reaches by jumping (not next in the arrangement).
- `POST /api/setlist/reset-order`.

### 🔧 Fixes
- **Markers follow the set order.** `SONG END` goes to the next song *of the set* and `[STOP]` cues it
  for Play, however the songs are ordered. A `SONG END` on the last song of the set now stops
  playback, instead of carrying on into the next song in the arrangement — after reordering, that
  could be a song you already played, or a `+LOOP` transition note that would loop indefinitely.

### 🔧 Under the hood
- Tests for reordered sets with `SONG END`, `[STOP]`, skipped songs and Stop After Song, including
  one built from a real session's marker layout (52 tests).

---

## [3.3.0] — 2026-12-04

### ✨ New
- **Plugin controls, redesigned.** Devices named `+CONTROL` now show as cards grouped by track:
  real knobs (drag up/down or sideways, Shift = fine, arrow keys, mouse wheel) with Live's own
  readouts, LED switches, segmented buttons for choices (or a menu when there are many), and the
  device's on/off as a power button (the card greys out when bypassed). New **Plugins** tab on `/mixer`.
- **Channel view.** Tap a track name in any mixer (page or canvas widget) to open just that
  track: a big send fader for the current in-ear mix plus every plugin control on it. Tracks with
  plugin controls get an **FX** badge. Bottom sheet on phones, Esc / tap outside to close.
- **Plugin controls canvas widget.** Show a whole plugin as a card, or tick 1–3 controls to get
  them big and filling the widget (e.g. one giant Gain knob and a Mute button for the drummer).
- **Mixer links:** `/mixer?tab=plugins`, `/mixer?mix=<return name>`, `/mixer?track=<track name>`
  (opens that track's channel view: handy as a home-screen bookmark per performer).

### 🔧 Fixes
- Fader caps no longer cover the track name at the top of their travel; dB scale stays aligned.

---

## [3.2.0] — 2026-12-04

### ✨ New
- **One menu bar everywhere.** Setlist, Canvas, Mixer and Lyrics share the same bar: logo (home) and
  title on the left, then the page links (current page lit), that page's own buttons, Comms and the
  connection dot, in the same place on every page. On phones the page links fold into one menu.
- **Mixer widget for canvases**: pick the in-ear mix and exactly which tracks (and performer controls)
  it shows; vertical, horizontal or automatic faders. Saved by name, so it survives restarting Live.
- **Performer controls**: name a device `… +CONTROL` in Live (e.g. a Utility on the click) and its
  parameters appear in the mixer's new **Controls** tab and in canvas Mixer widgets: faders,
  on/off switches and choice buttons, synced live. `+CONTROL[Gain, Mute]` limits the parameters.
  New endpoint: `POST /api/mixer/param { key, value }` (refuses anything not under `+CONTROL`).
- **Big drag-scroller** on the mixer: a large switch-style handle along the bottom (on the right in
  the phone/rows layout) for scrolling a wide console with one thumb.

### 🎨 Design
- Glassy header with an accent hairline, segmented page switcher, tilting logo on hover.
- Mixer: deeper fader tracks, gradient fills in the track colour, glowing colour caps, restyled mix tabs.
- Setlist: rounded section rows, softer active-song highlight, a progress line that only glows once a
  section has started, rounder toasts and dialogs. Pages fade in gently (off with Reduce Motion).

### 🔧 Under the hood
- The fader console is now one shared module (`public/mixer-core.js`) used by `/mixer` and canvases.

---

## [3.1.0] — 2026-12-04

### ✨ New — more AbleSet locator notation (existing markers unchanged)
- `{description}`, `#tags`, `[color]` (all 18 AbleSet colours, songs and sections), `[m:ss]`
  duration override, `[nosong]`, `[.class]`, and `>>` quick sections.
- `+PAUSE`: pauses playback when the marker is reached and cues it for Play.
- `+LOOP:N`: loops N plays in total, then plays on; loop badges show the pass (`LOOP 2/4`).
- Setlist header shows time left and an estimated finish time while playing.
- Performance view shows the current song/section description.

---

## [3.0.0] — 2026-12-04

A major update for live shows: crew communication, an in-ear monitor mixer, custom screens,
note markers, automatic loops, a new menu bar and a long list of reliability fixes.

### ⚠️ Changes in behaviour (why this is 3.0)

- **Stop After Song is now one-shot.** It stops where the current song ends (also at a `SONG END`
  marker), switches itself off, and cues the next song — or your queued jump — so Play starts it.
  It is no longer saved between launches. An old saved "always stop" setting is ignored.
- **`SONG END` never stops playback.** It jumps (quantized) to the next song in setlist order. Only
  `[STOP]` / `--- STOP ---` markers and Stop After Song stop.
- **`SONG END` plays into a note that follows it.** If `!! … !!` notes sit between a song's
  `SONG END` and the next song, playback goes to the first note instead of skipping it (STOP and
  Stop After Song still cue the next song).
- **Tapping a song while stopped cues it immediately** in every jump mode, with no confirmation —
  Play then starts that song.
- **Header reorganised into a menu bar** (see below). The reload button and jump-mode selector
  moved into **Settings**; the QR code and themes moved there too.
- **Transport order** is now Prev · Play/Stop · Loop · Next.
- `!! … !!` cue names are now **notes**, not songs.

### ✨ New

#### Monitor mixer (`/mixer`)
- In-ear monitor mixing from any phone, tablet or computer.
- Controls **only the sends into return tracks named with `+RETURN`** (e.g. `Drums Return +RETURN`).
  Track volumes, pans, master and other returns can't be reached — the server refuses them — so the
  FOH mix is never affected.
- Pick whose mix with the tabs; each device remembers its choice.
- All guide tracks (`+GUIDE`, `+LOOPGUIDE`, `+JUMPGUIDE`) share one **Guide** fader.
- Live's own dB readouts and a dB scale.
- Console of vertical channel strips on tablet/desktop; one horizontal fader per row on phones.
- Faders move relative to where you grab them, so a stray tap never jumps a level. Shift = fine
  adjust, arrow keys work.
- **Lock** freezes the faders on that device.
- Changes made in Live or on other devices show up live.

#### Comms — crew & band messages
- A **Comms** panel on every page (main view, Canvas, Lyrics, Mixer). Each device picks a name/role
  once; the **To** menu lists everyone online.
- Messages pop up in the corner of the screens they're for, with **Got it**; the sender sees who
  acknowledged.
- **Quick messages** in sub-menus so nobody scrolls mid-show: **Show stop** (press and hold),
  *My Mix*, *Monitors*, *Drums*, *Guitar*, *Bass*, *Microphone*, *Signal*, *Security*, *General*.
- **My Mix**: More / Less → whose ears → a source, including tracks pulled from the Live set.
- Free-text messages (optionally urgent), a log, and per-device settings (pop-ups, see all
  messages, urgent beep).
- Urgent messages are red, pulse, vibrate phones and stay until answered.
- Works while Live is disconnected; late joiners catch up on recent messages.

#### Canvas — custom views (`/canvas`)
- Build your own screens from widgets: Play/Stop, Stop, Loop, Prev/Next cue and song, song title,
  section, up next, song notes, setlist, progress bars, time remaining, visual metronome, position,
  tempo, clock, lyrics, loop indicator, status, text.
- Comms widgets (open Comms, one-tap quick message, message feed) and a **Note** widget.
- Templates: Big transport, Crew display, Lyrics + click, Progress wall, Blank.
- Drag to move, drag the corner to resize, tap for settings.
- **Display only** mode for crew screens, **Full screen** / kiosk links.
- Saved on the host computer and synced live to every device.

#### Note markers — `!! THIS IS A NOTE !!`
- Locators named `!! … !!` are messages for the band and crew.
- Shown as a banner when playback reaches them (large in the Performance view) and announced up to
  16 bars ahead with a countdown.
- Notes **between songs** are their own items in the setlist: tap to go there, and the Loop button
  loops them. While on one, the Performance view shows "Between songs".
- `!! TUNE DOWN !! +LOOP` loops the note's stretch automatically until switched off.

#### Automatic loops — `+LOOP`
- Add `+LOOP` to any section (`> Verse 1 +LOOP`), song or note marker: when playback reaches it, it
  loops (from that marker to the next) until you switch the loop off, then plays on. It re-arms the
  next time playback enters it.
- A small ↻ icon marks markers that loop automatically; the flag itself isn't shown.
- With a loop active, `+GUIDE` tracks are muted and `+LOOPGUIDE` tracks become audible.

#### Menu bar & Settings
- New borderless menu bar: **Comms · Settings · Mixer · Canvas · Lyrics · Performance**.
- **Settings** panel: jump mode, Stop after song switch, reload setlist from Live, connect a device
  (QR code), themes, and the app version.
- A "Stopping after song" pill in the header while Stop After Song is armed (tap to cancel).
- Font Awesome icons throughout (bundled, works offline).

#### Lyrics in the Performance view
- Synchronized lyrics (current and next line) appear in the Performance view.

### 🛠 Fixed

- **LiveControl had to be opened before Live / before loading a set.** It now connects in any order,
  retries until a set is available, survives Live restarts and set changes, and never ends up
  connected with an empty setlist.
- **Resuming after a pause jumped back to the start of the set** — Play now resumes from the playhead.
- **Section jumps with `+SECTIONS` clips weren't quantized** and jumps while stopped played the wrong
  place. All jumps now land exactly on the next bar/section boundary.
- **Queued jumps fired a bar late.**
- **The UI froze after Live was restarted** (listeners weren't re-attached).
- **The server crashed if a transport button was pressed while Live was disconnected** — it now
  answers "Ableton Live isn't connected".
- **`+GUIDE` tracks weren't recognised**, and `+LOOPGUIDE` only played in some loops.
- **The Mac app failed to start ("LiveControl failed to start")** on machines where Node came from
  Homebrew. The app now bundles a self-contained Node and every build is boot-tested.
- **New server files could be left out of the app bundle** — the build now includes all of them and
  fails if the bundled server doesn't start.
- **App builds failed to sign** when the project sits in a synced Desktop folder.
- **Phone header overflowed**; on small screens the menu bar shows icons only.

### 🔧 Under the hood

- New endpoints: `/api/mixer`, `/api/mixer/send`, `/api/jump/note/:id`, `/api/comms*`,
  `/api/canvases*`, `/api/version`; `/api/loop` accepts a `noteId`.
- WebSocket messages: `mixer`, `canvas`, and a separate `/comms` channel.
- Fake-Live test suite for the bridge (`test/bridge.test.js`) plus Comms and lyrics tests —
  32 tests in total (`npm test`).
- The app's version now comes from `package.json` (Info.plist and Settings).
- `build_app.sh`: self-contained Node selection, smoke test, signing in a temp folder.
  Install a build with `ditto --noextattr --norsrc LiveControl.app /Applications/LiveControl.app`.

---

## [2.2.0] and earlier

The foundation this release builds on:

- Setlist built from Ableton locators (`Song`, `[Song]`, `> Section`, `[NEXTMARKER]`, `[STOP]`,
  `// comment`), with `+SECTIONS` clip tracks.
- Web control from any device on the network; transport (play, stop, continue, next/prev cue).
- Song and section jumping with jump modes (Quantized, End of Section, End of Song, Dynamic, Manual).
- Section loops via the Loop button and `+LOOPFULL`, using Ableton's own loop brackets.
- Performance view for a second device.
- Synchronized lyrics page (`/lyrics`) from `+LYRICS` MIDI tracks, with track and line formatting flags.
- Song colours, song notes, drag-to-reorder setlist (saved), track mute/solo.
- Keyboard shortcuts (Space, ←/→), QR device connection, themes, responsive layout.
- macOS app with a menu-bar QR code.
