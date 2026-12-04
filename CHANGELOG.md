# Changelog

All notable changes to LiveControl. Versions follow [Semantic Versioning](https://semver.org).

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
