# LiveControl

**Version 4.0.0** · see [CHANGELOG.md](CHANGELOG.md)

A free, open source app to control Ableton Live from any device on your local network via a browser.
## Features

- 🎵 **Setlist from cue points** — automatically parses Ableton locators into a setlist
- 🎛️ **Web control** — open on any phone, tablet, or computer on the same WiFi
- ▶️ **Transport** — play, stop, continue, next/prev cue
- 🔀 **Song jumping** — tap any song to jump to it in Ableton
- 📋 **Sections** — expand songs to see and jump to sub-sections
- 🛑 **Song end markers** — `[STOP]` ends the song, stops playback, and parks the playhead on the next song so Play starts it; the previous section runs up to that marker
- 🔁 **Section loops** — use the loop button or add `+LOOP` / `+LOOPFULL` to a section cue; LiveControl draws and enables Ableton's own loop brackets
- 🎤 **Performance mode** — a large, second-device-friendly now-playing view with shared loop feedback
- 🎤 **Synchronized lyrics** — a separate `/lyrics` page that follows the playhead (see below)
- 🧩 **Canvas (custom views)** — build your own screens at `/canvas`: big Play/Stop/Loop buttons, full-screen progress, visual metronome, large lyrics, loop indicator, crew displays. Saved on the host computer (see below)
- 💬 **Comms** — quick crew/band messages (Show stop, My Mix, Monitors…) that pop up on every screen
- 🎧 **Monitor mixer** — in-ear mixes from any device at `/mixer`: sends to `+RETURN` return tracks only, so FOH is never touched (see below)
- ❗ **Note markers** — `!! TUNE DOWN !!` cues for the band, in the setlist, as banners and on canvases; notes between songs are their own setlist items and can loop
- 🎨 **Song colors** — color-code your setlist
- 📝 **Song notes** — add notes, chords, or instructions per song
- ↕️ **Reorder** — drag setlist songs (the list scrolls while you drag), or use Move up/down and **Play next**; order survives reloads, including duplicate titles. Playback follows the set order even when songs sit back-to-back in a different order in Live, and stops after the last song of the set. Skipped songs wait in **Not in this set** to be added back. Settings → *Reset order to Live's arrangement* undoes it all
- 🔇 **Track mute/solo** — control any track from the Tracks tab
- ⌨️ **Keyboard shortcuts** — Space (play/stop), ←→ (prev/next cue)
- 📷 **QR device syncing** — scan a QR code (QR button in the header, or the Mac app's menu bar) to open LiveControl on a phone or tablet
- 📱 **Fully responsive** — works great on iPhone, iPad, and desktop

## Setup

### macOS app

Open `LiveControl.app` to run LiveControl from the menu bar. Click the **LC** menu bar icon to see that LiveControl is running, scan the QR code to open it on a phone or tablet on your Wi-Fi, or copy the phone / tablet and local URLs. The gear in that panel lets you show/hide the LiveControl window or quit. The app starts and stops its local Ableton bridge automatically. Setlist notes, colors, and ordering are stored in `~/Library/Application Support/LiveControl`.

The app bundle includes Node.js and all server dependencies. You do not need to use Terminal or install Node.js. Ableton Live must have the **AbletonJS** control surface enabled under **Settings → Link, Tempo & MIDI → Control Surface**. The Remote Script is bundled inside the app at `Contents/Resources/LiveControl/node_modules/ableton-js/midi-script`; copy its `AbletonJS` folder into Ableton's `User Library/Remote Scripts` folder if it is not already installed, then restart Live.

To rebuild the Mac app from this source project, run `npm install` and `npm run build:app`.

### 1. Install the MIDI Remote Script

Copy the MIDI script into Ableton's Remote Scripts folder:

**macOS:**
```bash
cp -r node_modules/ableton-js/midi-script ~/Music/Ableton/User\ Library/Remote\ Scripts/AbletonJS
```

**Windows:**
```
Copy node_modules\ableton-js\midi-script to:
C:\Users\[YourName]\Documents\Ableton\User Library\Remote Scripts\AbletonJS
```

### 2. Activate in Ableton

1. Open Ableton Live
2. Go to **Preferences → Link, Tempo & MIDI**
3. Under **Control Surfaces**, add **AbletonJS** as a control surface
4. No input/output assignment needed

### 3. Run LiveControl

```bash
npm install
npm start
```

### 4. Open in browser

- **This machine:** http://localhost:3000
- **Other devices:** http://[your-ip]:3000

The server prints your local IP on startup.

---

## Setlist notation

LiveControl reads cue point names from your Ableton arrangement view:

| Cue point name | Effect |
|---|---|
| `Song Title` | Creates a song entry |
| `[Song Title]` | Creates a song entry (bracket notation) |
| `> Verse` | Section within the current song |
| `> Verse 1 +LOOP` | Loops automatically when playback reaches it (from this cue to the next), until you switch the loop off — then it plays on |
| `Song Title +LOOP` | Same for a song marker: loops from the song to its first section (or the whole song if it has none) |
| `> Chorus +LOOPFULL` | Marks a full section loop |
| `> Chorus` | Another section |
| `[NEXTMARKER]` | Real starting point of the song — jumping to the song jumps here instead, skipping lead-in silence |
| `[STOP]` or `--- STOP ---` | End of the song; playback stops at this marker |
| `!! TUNE DOWN !!` | Note marker: a message for the band/crew. Shown as a banner (and large in the performance view) when playback reaches it, and announced up to 16 bars ahead with a countdown. Canvas has a **Note** widget. The closing `!!` is optional. A note between a song's `SONG END` and the next song is **its own item in the setlist** (tap to go there; the Loop button loops it) and `SONG END` plays into it instead of skipping it. |
| `!! TUNE DOWN !! +LOOP` | A note that loops automatically (from the note to the next marker) until you switch the loop off — e.g. a transition while the band retunes |
| `>> Chorus` | Quick section (marked with ⚡) |
| `> Vamp +LOOP:4` | Loops automatically, plays **4 times in total**, then plays on (badge shows `LOOP 2/4`). Works on songs and notes too |
| `> Break +PAUSE` | Playback pauses when it reaches this marker (songs or sections) and stays cued there, so Play resumes from it. Jumping onto it doesn't pause |
| `Song {Capo 2, Key: G}` | Description, shown under the song / next to a section, and in the performance view |
| `Song #rock #encore` | Tags, shown as chips |
| `Song [blue]` / `> Verse [red]` | Colour (any of AbleSet's 18: gray red orange amber yellow lime green emerald teal cyan sky blue indigo violet purple fuchsia pink rose). A colour picked in LiveControl wins |
| `Song [3:20]` | Length shown in the setlist and used for set totals (progress bars still follow the real playhead) |
| `Interlude [nosong]` | Not numbered as a song (still counts toward set length; add `[0:00]` to exclude it) |
| `Song [.bold]` | Adds a CSS class to the song's row |
| `// comment` | Ignored |

**Example arrangement:**
```
1.1.1  Intro
3.1.1  [NEXTMARKER]      ← song actually starts here; jumping skips the lead-in
33.1.1 > Verse 1
65.1.1 > Chorus +LOOP
97.1.1 [STOP]
97.1.1 Second Song
97.1.1 > Drop
161.1.1 [STOP]
```

Ableton reports locator and playhead positions in beats. LiveControl converts them to minutes and seconds using the current tempo.

`+LOOP` can sit anywhere among a name's flags (`> Bridge +LOOP +SKIP`) and isn't shown in the setlist; a small ↻ icon marks markers that loop automatically. After switching such a loop off, it re-arms the next time playback enters that marker.

After editing cue points in Ableton, open **Settings** in the menu bar → **Reload setlist from Live**.

---

## Synchronized lyrics

Open **Lyrics** in the header (or go to `http://[your-ip]:3000/lyrics` on any device). Create a MIDI track named `Vocals +LYRICS` with one clip per lyric line; the clip name is the text and its start/end define when the line is active. Press ↺ after editing clips.

- Lines, section headers (from `>` cues / `+SECTIONS` clips) and the song title scroll with playback; long gaps show a 4-dot countdown.
- Tap a line to jump there, a section header to jump to the section, the title to jump to the song. The lock button disables taps.
- Several `+LYRICS` tracks: pick one from the selector (remembered per device), or open `/lyrics?track=Lead%20Vocals`.
- Track-name flags: `[blue]` (any AbleSet colour) `[large|small|tiny]` `[left|center]` `[mono]` `[nofade]` `[nozoom]` `[nosections]` `[linemarker]` `[progress]` `[top]` / `[top+2]` `[+150ms]` / `[-200ms]` / `[+1n]` (delay, only while playing) `+CLIPCOLORS` / `+CC`
- Line attributes at the start of a clip name: `[blue]`, `[large]`, `[left]`, `[mono]`, `[<]` / `[>]` (force a line before/after a section header the clip crosses). Use `**bold**`, `*italic*`, and `\` for a line break within one clip.
- Not yet supported: ChordPro chords/transposition, images, `[allsongs]`.

### Lyrics tagger

Instead of drawing clips by hand, press **Tag** on the Lyrics page (or open `/lyrics/tag`):

1. Pick the `+LYRICS` track and the song, then paste the lyrics, one line per row. **Use lines already in Ableton** starts from the clips that are already there, keeping their `[flags]`.
2. Play the song in Live. Hold **Space** (or the on-screen button) while each line is sung and let go when it ends. Taps are recorded in beats from Live's playhead, so they stay in sync whatever the tempo or warping. Click a line to redo it (the playhead goes back two bars before it). **Undo last** and **Reset** work as you'd expect. Unfinished work is saved in the browser.
3. **Shift all lines** by a few milliseconds if your taps were consistently late or early. Then **Write to Ableton**.

Writing replaces every clip on that track that starts inside the song (from its locator to the next song's), then reloads the lyrics. **Restore previous lines** puts back what was replaced (press it again to redo). This is kept until LiveControl restarts.

- On **Live 12.1 and older**, clips are written through a temporary clip in the track's Session view, so the lyrics track needs **one empty clip slot**. On Live 12.2+, clips are created directly in the arrangement.
- The lyrics track must be a MIDI track.

Tests: `npm test`.

---

## Canvas (custom views)

Open **Canvas** in the header (or `http://[your-ip]:3000/canvas`). Pick a template — *Big transport*, *Crew display*, *Lyrics + click*, *Progress wall* or *Blank* — then press **Edit**:

- **+ Add widget**: Play/Stop, Stop, Loop, Prev/Next cue, Prev/Next song, Song title, Section, Up next, Song notes, Setlist, Song/Section progress, Time remaining, Visual metronome (pips / flash / big number), Position, Tempo, Clock, Lyrics, Loop indicator, Status, Text.
- Drag a widget to move it, drag its corner to resize, tap it for settings (label, colour, text size, widget options). Columns/rows set the grid.
- **Mixer** widget: an in-ear console on your canvas. In its settings, pick the mix (return) and tick which tracks and `+CONTROL` parameters it shows (none ticked = every track). *Faders* switches between vertical, horizontal or automatic. Choices are saved by name, so they survive restarting Live.
- **Plugin controls** widget: a `+CONTROL` device as a card, or tick 1–3 of its controls to show them big.
- **Display only** turns off every button and tap — for crew screens that must never control playback.
- **Full screen** hides the toolbar (tap the corner button to bring it back). `…/canvas?id=<id>&kiosk=1` opens a canvas straight into that mode; *Copy link to this canvas* in the ⋮ menu gives you the URL.

Canvases are saved on the computer running LiveControl in `canvases.json` (next to `setlist-meta.json`; in the Mac app: `~/Library/Application Support/LiveControl`). They don't depend on any browser's storage, every device sees the same canvases, and edits show up live on every device displaying that canvas.

## Monitor mixer (in-ears)

Open **Mixer** in the menu bar (or `http://[your-ip]:3000/mixer`). It controls **only the sends from your tracks into in-ear return tracks**, so the FOH mix can never be changed from here.

- In Ableton, add `+RETURN` to each in-ear return track's name, e.g. `Drums Return +RETURN` (shown as *Drums Return*). Other returns (reverbs, FOH buses) are ignored. Then **Settings → Reload setlist from Live**.
- Pick whose mix at the top (remembered per device). Each track gets a fader with Live's own dB readout; all guide tracks (`+GUIDE`, `+LOOPGUIDE`, `+JUMPGUIDE`) share one **Guide** fader.
- Faders move from where you grab them — a stray tap never jumps a level (Shift = fine adjust; arrow keys work). **Lock** freezes the faders on that device. Changes made in Live or on other devices appear live.
- **Level meters**: the slim green→red bar beside each fader (under it on phones) shows the track's output level in Live. A guide strip shows its loudest guide track. Live is only asked for levels while a mixer is open somewhere: about 10 times a second while playing, rarely while stopped, and one round of requests at a time so it never piles traffic onto the connection used for jumps.
- Tablet/desktop: console of vertical strips. Phone: one horizontal fader per row.
- **Big scroller**: when strips don't fit, a chunky drag handle appears along the bottom (on the right on phones). Drag it, or tap the track to jump there.
- **Channel view**: tap a track's name (tracks with plugin controls show **FX**) to open just that track: a big send fader plus its plugin controls. Links: `/mixer?track=CLICKS` opens it directly, `/mixer?mix=A-IEM`, `/mixer?tab=plugins`.
- **Performer controls**: in Live, rename a device to include `+CONTROL` (select it, ⌘R), e.g. a Utility on the click named `Click +CONTROL[Gain, Mute]`. A **Plugins** tab then shows it as a card grouped under its track: knobs for continuous parameters (drag, Shift = fine, arrows, wheel), LED switches for two-state ones, segmented buttons or a menu for choices, and a power button for Device On. `[Gain, Mute]` limits it to those parameters (leave it out for all). Only top-level devices on tracks and return tracks, and nothing without `+CONTROL` can be changed.

## Comms (crew & band messages)

Press **Comms** (main header, Canvas toolbar, the speech-bubble on the Lyrics page — or a Comms widget on a canvas). The first time, each device picks a name or role (*Drums*, *FOH*, *Monitors*…); the **To** menu lists everyone online.

- **Quick**: one big **Show stop** (press and hold to send) and sub-menus — *My Mix*, *Monitors*, *Drums*, *Guitar*, *Bass*, *Microphone*, *Signal*, *Security*, *General* — each with the common issues, one tap to send.
- **My Mix**: More / Less → whose ears (mine, Vocals, Guitar, Bass, Drums, Keys, everyone's) → tap a source: common ones (Click, Vocals, Kick…) or a track pulled from the Live set (guide/cue/section/lyrics tracks are left out). Sends e.g. *“More Click in Drums’ ears”*.
- **Type**: free text, optionally urgent. **Log**: everything with who answered. **Settings** (per device): pop-ups on/off, see messages sent to anyone (stage manager / crew display), beep for urgent messages (off by default — it plays through that device's audio output).
- Messages pop up in the top-right corner of every screen they're for, with **Got it**; the sender sees *“FOH: got it”*. Urgent messages (Show stop, Monitors dead, security) are red, pulse, vibrate phones and stay until answered; others fade after 25 s and stay in the log.
- Canvas widgets: **Comms** (opens the panel), **Quick message** (one chosen message per button — urgent ones ask to confirm), **Comms messages** (latest messages, for crew displays).
- Comms works even while Live isn't connected (the button is on the *Connecting* screen too). Messages are kept in memory on the host (last 150), so devices that join late catch up.

---

## API Reference

All endpoints return `{ ok: true, ... }` or `{ ok: false, error: "..." }`.

### Transport
| Method | Path | Body | Description |
|---|---|---|---|
| POST | `/api/play` | — | Start playback |
| POST | `/api/stop` | — | Stop playback |
| GET | `/api/connect` | — | LAN addresses other devices can use |
| GET | `/api/connect/qr.svg?i=0` | — | QR code (SVG) for a LAN address |
| POST | `/api/continue` | — | Continue from current position |
| POST | `/api/next-cue` | — | Jump to next cue point |
| POST | `/api/prev-cue` | — | Jump to previous cue point |
| POST | `/api/tempo` | `{ bpm: 120 }` | Set tempo |

### Setlist
| Method | Path | Body | Description |
|---|---|---|---|
| GET | `/api/state` | — | Full current state |
| POST | `/api/reload` | — | Re-read cue points from Ableton |
| POST | `/api/jump/song/:id` | — | Jump to song |
| POST | `/api/jump/section/:songId/:sectionId` | — | Jump to section |
| POST | `/api/jump/time` | `{ beat: 32 }` | Move the playhead to a beat position (used by lyrics taps) |
| POST | `/api/loop` | `{ songId, sectionId }` or `{ active: false }` | Enable or clear the shared loop |
| POST | `/api/setlist/reorder` | `{ order: [id, ...] }` | Reorder songs |
| GET | `/api/lyrics/lines?track=&song=` | — | Lines on a lyrics track inside a song (raw clip names) and the song's beat range. `track` is the lyrics-payload track id, `song` the song's `orderKey` |
| POST | `/api/lyrics/write` | `{ track, song, lines: [{ text, start, end }] }` | Replace that song's lyric clips (beats) |
| POST | `/api/lyrics/restore` | — | Put back the clips the last write replaced |

### Canvases
| Method | Path | Body | Description |
|---|---|---|---|
| GET | `/api/canvases` | — | List canvases |
| GET | `/api/canvases/:id` | — | One canvas |
| POST | `/api/canvases` | canvas | Create (server assigns `id`) |
| PUT | `/api/canvases/:id` | canvas | Replace / save |
| DELETE | `/api/canvases/:id` | — | Delete |

Changes are broadcast over the WebSocket as `{ type: "canvas", payload: { id, canvas } }` (`canvas: null` when deleted).

### Comms
| Method | Path | Body | Description |
|---|---|---|---|
| GET | `/api/comms` | — | `{ messages, roster }` |
| GET | `/api/comms/tracks` | — | Track names from the Live set |
| POST | `/api/comms` | `{ text, from, fromId, to?, category?, urgent? }` | Send (`to` blank = everyone) |
| POST | `/api/comms/:id/ack` | `{ name, clientId }` | "Got it" |
| DELETE | `/api/comms` | — | Clear the log |

Live updates go over a separate WebSocket at `/comms` (`comms-init`, `comms-message`, `comms-ack`, `comms-roster`, `comms-clear`; clients announce themselves with `comms-hello`).

### Song metadata
| Method | Path | Body | Description |
|---|---|---|---|
| POST | `/api/song/:id/notes` | `{ notes: "..." }` | Save notes |
| POST | `/api/song/:id/color` | `{ color: "red" }` | Set color |
| POST | `/api/song/:id/exclude` | `{ excluded: true }` | Skip song in setlist |

---

## Configuration

Set the `PORT` environment variable to change the port (default: 3000):

```bash
PORT=8080 npm start
```

---

## Architecture

```
Ableton Live
   ↕ UDP (localhost only)
ableton-js MIDI script
   ↕
Node.js server (server.js)
   ├── Express HTTP → serves static files + REST API
   └── WebSocket → real-time state push (`state`) and lyrics (`lyrics`, sent on connect/reload)

Browser (any device on local network)
   ├── Fetches UI from http://[server-ip]:3000
   └── WebSocket connection for live updates
```

---

## Tech stack

- `ableton-js` — Ableton Live bridge (MIT)
- `express` — HTTP server
- `ws` — WebSocket server
- Vanilla HTML/CSS/JS frontend (no build step)
