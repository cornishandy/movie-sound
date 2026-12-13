# Decisions

Why Movie Sound works the way it does. Newest first.

## DSP audit and calibration suite (13 Dec 2026)

An offline audit of the sound chain (EQ, leveler, limiter, ceiling, worklets) using synthetic film sound and the *Mother of Flies* measurement. `tools/dsp/` renders the bridge's own `wireGraph()` and the real `dynamics.worklet.js` in Node. `tests/dsp-calibration.mjs` (24 checks, part of `npm test`) and `tools/benchmark-dialogue-clarity.mjs` (writes `measurements/dialogue-clarity-benchmark.html` and `.json`) both use it.

- **Fixed (meters only):** with AUTO off, the leveler meter showed the reduction of the compressor that AUTO routes around. That is where the session log's 0.7–2.9 dB "leveler" readings came from. And if a worklet failed to load, the meters read the missing stage. `appliedReductions()` now takes each reading from the stage `applyRouting()` actually sends the audio through. The sound is unchanged. (The extension already zeroes the leveler with AUTO off, but its meters still read a worklet stage that failed to load.)
- **Left as is, documented:** each of these would change the sound. The bridge copies the extension's DSP exactly, so any change belongs in the extension first.
  - The Fast limiter lets bass-heavy presets reach the clean ceiling above full scale. The ceiling then flattens the peaks, which is hard clipping. Look-ahead, the startup setting, never does this.
  - Chrome reads the HPF's Q of 0.707 in dB. The result is a +1.7 dB bump near 26 Hz instead of a flat Butterworth response, which would need Q −3.01 dB.
  - AUTO's compressor adds +2.86 dB of automatic makeup gain, so AUTO lifts quiet passages too.
  - The loudness-match worklet's K-weighting (built with RBJ formulas) is within 0.5 dB of BS.1770, and the trim it produces is within 0.1 dB.
- **Verified:** the look-ahead limiter never goes over its −0.63 dBFS ceiling, even with spikes to +40 dB. The bass-only leveler's crossover sums flat. Every preset stays under the ceiling with the startup dynamics.

## Work without the iFi DAC turned on (8 Dec 2026)

Andy wanted Movie Sound to launch and play through BlackHole to his LG TV (and KEF speakers) even when the iFi Pro iDSD is powered off. Three things used to block that:

- **`movie-audio is-on`** only checked whether Mac sound was on BlackHole 2ch. If Mac sound was already on BlackHole while the bridge wasn't open, double-clicking Movie Sound treated it as "on" and ran `off` instead of `on`. It now requires an open bridge tab (or running server in headless mode) alongside BlackHole.
- **`movie-audio off`** hardcoded switching back to `iFi Pro iDSD ` and exited on failure before closing the bridge. `on` now remembers the previous non-BlackHole output (passing it to the bridge tab as `?output=...`), and `off` restores that saved output — or falls back to iFi → another external output (e.g. LG TV) → built-in speakers — always closing the bridge tab and stopping the server.
- **`bridge/bridge.js`** refused to start without an explicit dropdown pick when iFi was absent. `pickDefaultOutput` now matches `?output=...` first (handling Chrome's `(HDMI)` / `(VID:PID)` / `(Built-in)` suffixes), then falls back to iFi → external output → built-in speakers. Changing the Output dropdown while running also switches live. BlackHole feedback loops, mutable default aliases, and physical microphones remain strictly refused.

## EQ ranges doubled again, matching extension 1.5.9 (20 Oct 2026)

Andy asked to "increase range again by 2x for low/mid/high" (4:17 AM). Movie Sound 1.1.2 now accepts Bass 0 to +56 dB and Mid and High −24 to +24 dB, matching extension 1.5.9. `tests/follow-chrome.mjs` checks every new end, refusal one 0.5 dB step past each, and acceptance of the old +28 / ±12 values. Out-of-range or non-finite settings are still refused whole, never clamped. Processing, switches, defaults, presets and the saved settings copy are unchanged. Install 1.1.2 with or before extension 1.5.9 so the new ends can be followed.

## Bigger EQ ranges, matching the extension's 1.5.8 (19 Oct 2026)

The extension's Bass slider now goes to +28 dB and Mid and High to −12 / +12 dB (they were +14 and ±6), at Andy's request ("I'd like to increase them to double what they are, if possible"; cuts "±12 dB"). Movie Sound 1.1.1 accepts the same ends in `CHROME_PARAM_RANGES` (`bridge/bridge.js`). Without this it would have refused every setting past the old ends and kept playing the previous sound.

- **Refused, never clamped, as before.** Anything outside the new ranges, or not a finite number, is refused whole: the sound stays and the page says it can't use the settings. `tests/follow-chrome.mjs` checks every new end and one step past each.
- **Nothing else changed.** The processing is the same (the default chain and every switch), presets keep their numbers, and the saved copy in `bridge/chrome-settings.js` is untouched.
- **Release together.** Install Movie Sound 1.1.1 with or before extension 1.5.8; an older Movie Sound refuses the new big settings.

## Following the Tidal extension's EQ live (19 Oct 2026)

Before this, the bridge used a saved copy of the extension's presets (`bridge/chrome-settings.js`, written by `tools/import-chrome-audio-settings.mjs`). It always started on the same preset, and it never saw later edits. The goal was to have Movie Sound play whatever the extension is set to, live, without adding much that could break ("I don't want to introduce exponential complexity to this, for resilience and reliability purposes").

**Three ways were considered.** Route A was chosen. B and C are written down here in case this changes later ("note what we talked about for other possible options, in case I want to change something about this in the future").

| | How Movie Sound learns the current EQ | For | Against |
|---|---|---|---|
| **A (chosen)** | A small separate script in the Tidal extension (`movie-sound-link.js`) runs only on the bridge page, at `http://127.0.0.1:8791`. It hands the page the extension's saved settings when the page opens, and again each time they change. | Instant. Fewest moving parts. Uses Chrome's own storage API, so a Chrome update can't break it by changing its file format. | Adds code to the Tidal extension (it needed release 1.5.7). That was the main objection: "I wanted to keep movie-sound out of the tidal extension, but fine". So everything for Movie Sound lives in that one file, and the rest of the extension is untouched. Removing the file and its manifest entry undoes it. |
| B | The bridge server reads Chrome's saved settings file every 3 seconds. That's LevelDB, under `Local Extension Settings/<extension id>`, read through a temporary copy. | No change to the Tidal extension. | It depends on Chrome's internal file format. A review (GPT-6.1-Sol) found that a safe reader needs much more: it must follow LevelDB's MANIFEST and CURRENT files (or old values can come back after a compaction), check the copy didn't change while being read, and check every block's checksum. It also needs a new server endpoint with Host-header checks. Cost was never the problem: measured on 19 Oct, checking the file's size and date took about 7 µs, and a full copy and read about 9 ms. |
| C | Read the settings once, each time Movie Sound starts, plus a "Re-read" button. | Simplest. | An edit only takes effect after a restart or a click. |

**Rules that hold for any route:**
- **Unsaved slider moves are followed.** The extension stores the current sliders (`currentParams`) on every move, so Movie Sound doesn't need the preset to be saved.
- **The extension's AUDIO EQ on/off switch is not followed.** That switch turns the EQ on or off for a Chrome tab. If you watch a film in Chrome with Movie Sound on, the sound is processed twice, and turning the extension's EQ off fixes that. If Movie Sound copied the switch, the film would end up with no EQ at all.
- **The "Flat (Bypass)" preset is followed.** Choosing it is a preset choice like any other.
- **While following, the bridge page's preset and dynamics menus are locked** and just show Chrome's settings. Untick **Follow Chrome** to pick by hand. Unticking keeps the sound as it is until you pick; ticking again plays Chrome's latest settings.
- **Pitch is always off while following.** The extension locks pitch off for video itself (its movie mode, 1.5.6), and a key shift would delay the sound against the picture.
- **The sound comes only from Chrome's current settings while following,** never from looking up a preset by name. Settings that arrive while Movie Sound is starting are applied before it goes live, and changes glide over 30 ms (EQ) or 20 ms (switches) instead of jumping.
- **After the extension is reloaded or updated,** the page says the link is lost and keeps the sound. Reload the page (turn Movie Sound off and on) when you're not watching to reconnect.
- **Anything unreadable or out of range is ignored,** and the sound playing stays as it is. Preset names are treated as plain data: a preset called `constructor`, or one called "Chrome's current settings", can't confuse the menu.
- **Without the extension** (missing, turned off, or older than 1.5.7), the bridge uses the saved copy in `bridge/chrome-settings.js`, as before.

**Reviews:** Claude Fable 5.1 and GPT-6.1-Sol reviewed the design before any code (both: go, with changes). Their fixes are the single source of truth while following, the reconcile at start, checking values before converting them, and the glides. `tests/follow-chrome.mjs` holds one regression for each.

**To switch to B or C later:**
- **B:** follow the reader requirements above, and keep the "rules that hold for any route" unchanged.
- **C:** have the bridge request settings only on Start, or on a button press.

The bridge's message handling doesn't care where the settings come from.

## Orion dropped; tools kept (19 Oct 2026)
The setup began in Orion, a WebKit browser that runs Chrome extensions. AMC+ won't stream in Orion, so films now play in Safari, and the Stream Quality HUD covers Safari through a userscript. The Orion tools stay in `orion/` in case they're needed again. Their checks run only on request, because they read your Chrome profile.

## Published (19 Oct 2026)
This repo was moved out of a scratch folder and published. These parts are public on purpose:
- the presets in `bridge/chrome-settings.js`;
- the *Mother of Flies* loudness readings in `measurements/`.

Settings from your other extensions stay out: `orion/extracted-settings.json` and `orion/staged-extensions/` are in `.gitignore`. So are the Orion checks that compare against those settings (`*.local.mjs`). The staging tool reads your subtitle fonts from your settings instead of naming them. Hard-coded home-folder paths became `$HOME` or `os.homedir()`. The live copy moved from a cache folder to `~/Library/Application Support/movie-sound/`, so a cache clean-up can't delete it.

## The double-click app (18 Oct 2026)
- **No Terminal.** Movie Sound.app is an AppleScript wrapper around `bin/movie-audio`.
- **It presses Start for you.** Chrome won't play a page's sound until someone interacts with the page, so the app presses Return on the page's focused Start button (this needs Accessibility permission). Then it leaves Chrome open in front on the bridge page (Andy, 14 Nov 2026: "don't auto-minimize the chrome app"; it used to minimize and hide Chrome).
- **Rebuild it only when its source changes.** Rebuilding re-signs the app, and macOS then forgets its Accessibility permission. `tools/install.sh` updates everything except the app.

## The bridge (18 Oct 2026)
- **After the browser, not in the page.** Protected video can't be tapped in the page (`createMediaElementSource` silences it). Instead, the browser plays to BlackHole 2ch, and a Chrome page captures that with `getUserMedia`.
- **The same sound as the Tidal extension.** The bridge's EQ, leveler, limiter and ceiling are copied from the extension, and its two worklets are byte copies. A test checks that they still match.
- **Output pinned to the DAC's own ID** with `setSinkId`. The system "default" alias (and "communications", or a blank ID) can be switched to BlackHole by macOS, which would feed the sound back into itself. So the bridge refuses those aliases and refuses any BlackHole output.
- **Microphones stay closed.** Input is BlackHole 2ch only, picked by its exact ID rather than Chrome's "Default" alias, which follows the Mac's input setting. A real microphone needs a deliberate override tick.
- **It stops if the DAC disappears.** The film then goes silent instead of moving to other speakers with the EQ still on.
- **The server is local and minimal.** It listens on 127.0.0.1 only, serves its own folder only, answers only GET and HEAD, and returns 400 for malformed paths.
- **Start and Stop are race-safe.** A run counter means a Stop cancels a Start that is still waiting for permission, and a stale Start can't undo a newer one.
