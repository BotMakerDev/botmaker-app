# Changelog

What each version of `botmaker-app` (`botmaker-pilot` until 2026-12-21) changes, in a few bullets. The top section becomes the GitHub Release
notes (`tools/changelog-section.sh`), and the release refuses a version with no notes here.

Sections are `## [x.y.z] — YYYY-MM-DD`, newest first. Releases up to 0.5.0 have their notes on their GitHub
Release only.

## [0.13.0] — 2026-12-23

### Added

- **Any parameter but a secret is set from the phone.** One the phone has no control for has a **Set** button, which
  opens its own editor as the PC draws it: tap, scroll and drag on it, type in its fields, zoom with two fingers. The PC
  keeps each change as you go. It needs the next BotMaker on the PC.
- A lost connection greys the editor and opens it again when it is back.

### Changed

- A bot's page says a value in words where it showed the bot's Java, and writes a parameter's name as words: *Two step
  ways*.

### Fixed

- Android's Back closes one thing after another. A second Back in a row left the app with something still open.

## [0.12.0] — 2026-12-22

### Added

- **The Pilot is a tab**, beside Gallery, My PCs and Account, so the others stay one tap away while a PC is open. The
  connection stays when you leave it and the picture stops, which needs the next BotMaker on the PC. An amber dot on
  the tab says a run waits for you.
- **A chip per run** above the live screen, amber while it waits, and **+** to start another bot.
- **⚙ Params** under the live screen opens the parameters of the bot it shows.
- **⛶ Full** gives the live screen the whole phone; ✕ or Back leaves it. Turning the phone on its side hides the tabs too.

### Changed

- Back on the live screen leaves the app instead of closing the connection; *Disconnect* is in the ⋯ menu.

## [0.11.1] — 2026-12-22

### Fixed

- **The notification of a run that waits for you vibrates and pops up.** It has a channel of its own, *Runs waiting for
  you*, whose sound and vibration Android's settings change. Open the app once after the update.

## [0.11.0] — 2026-12-22

### Added

- **The gallery**: every bot of the BotMaker catalog, with a search. *Send to my PC* sends one to a PC of your account
  that is online, where Studio asks before it opens the bot.
- **Set up and start any bot of the PC**: *Start a bot* on the live screen, or *Bots on this PC* in its menu, lists
  them. A bot's page sets its parameters that are a text, a number, a yes or no or a choice, puts the author's value
  back, and starts it. The PC checks each value and says why it refuses one. Secrets and other types are set on the PC.
  The page of a bot that runs says that a change applies to its next run.

### Changed

- **The website's look**: its colours and fonts, light or dark as the phone is set, and its mark as the app's icon.
- **Three tabs**: *My PCs*, *Gallery* and *Account*. A request to join a PC shows on each of them. **‹** on the
  live screen comes back to the tabs.
- **Your account instead of the QR code**: a PC shows as soon as Studio signs in on it, and *Open pilot* is all there is
  to press: the first time you compare a code with the PC, then its pilot opens by itself. The QR code and the address
  are folded under *Add a PC without the account*.

- **A run that waits on you has a page of its own**, *Your turn*: what to do, a field whose text is typed on the bot's
  screen, and that screen whole below it with Touch already on. The card it replaces lay over the field to fill. *Live*
  leaves the page, and a bar on the live screen brings it back.

## [0.10.0] — 2026-12-22

### Changed

- **BotPilot is now BotMaker**, with a new Android id (`com.botmakerhub.app`) and file (`botmaker.apk`). Android sees a
  new app, so BotPilot cannot update to it: install BotMaker, sign in or scan your PC's QR code again, then uninstall
  BotPilot.

## [0.9.0] — 2026-12-21

- Sign in with Google or GitHub to see your PCs and runs, compare join codes and manage devices.
  QR pairing still works without an account.

## [0.8.0] — 2026-11-30

### Added

- **What a run waits on you for, on the phone** (2026-11-29, spec `2026-11-29-run-waits-on-you-design.md`): the
  host's new `status` message gives each run's plugin cards (headline, progress, facts, first picture) and its open
  question. The run shown gets an amber card over its picture while it waits, with the question's answer (text,
  number, whole number, yes/no or a choice), sent once by the new `answer` command; in All runs a waiting run is
  amber, first in its bot, with its card's headline.

## [0.7.0] — 2026-11-27

### Added

- A new screen: the run's state, reason and name on top, three buttons below (Start or Stop, Pause or Resume,
  Touch), and the rest in a `⋯` menu. In landscape the buttons are a rail beside the picture.
- Several runs at once: swipe the top line to move between the runs of one bot, or open "▦ N runs" to see every run,
  grouped by bot, with a small live picture of each. The golden wire file gained the host's `thumb` message and an
  `instance` on each `runs` entry for it.
- A red mark stays on the picture while touches control the PC.
- A light theme, following the phone.

- The release attaches `web.zip`, the page the SDK serves to a browser.
- The screen stays on while connected.
- Android's Back closes the keyboard, then the log, then the connection, instead of leaving the app.
- The phone says why there is no picture (the game window is closed, for example).

### Changed

- A refused pairing code says to scan the QR again, and is not retried.
- The app drops the connection while hidden or offline and takes a new one when it is back. With an SDK that
  sends heartbeats, a dead link is noticed within about 15 s.
- Interact is disarmed, and Start, Stop, Pause and Resume are off, while not connected.
- The app is no longer part of Android's backup, which held the pairing codes.
- A browser no longer offers the APK as an update. A local build shows the last tag as its version.

### Fixed

- A mistyped address no longer leaves a blank screen on every launch.
- A back swipe or a notification over the picture no longer taps in the game.
- Switching PCs no longer reconnects to the previous one or shows its run state.
- A pinch no longer presses a button in the game, and a finger held still is not let go after 30 s.
- A composing keyboard no longer types words twice, and the special keys keep the keyboard up.
- The empty part of the tool strip no longer swallows taps.
- Pictures that finish decoding late no longer overwrite newer ones.

## [0.6.1] — 2026-11-16

### Fixed

- The release carries its APK again. v0.6.0 published none: the tag's job found the release page sluice had
  written and refused to add to it. It now attaches the APK and leaves the notes.

## [0.6.0] — 2026-11-10

### Changed

- The GitHub Release notes come from this file's section for the version, as in every other BotMaker
  repository, no longer from the commit log.
