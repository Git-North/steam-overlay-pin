# Overlay Auto-Pin

A Millennium plugin that pins the in-game overlay's **Notes** and **web browser** windows to the game for you.
It does this by clicking Steam's own "Pin window to game" button, the same one you would click. Nothing else is
changed.

> **Untested in real Steam.** It is built on what [overlay-probe](../README.md) found in three real runs
> (Apple Silicon macOS, Steam publicbeta, Millennium lbk-macos fork, Warframe), and tested against a jsdom
> imitation of those windows. The first real run is the real test: see [Testing it](#testing-it-in-steam).

## Install

Copy `dist/dev.local.overlay-autopin.star` into Millennium's plugins folder (Steam → Millennium → Plugins has a
button that opens it):

| OS      | plugins folder                                             |
| ------- | ---------------------------------------------------------- |
| macOS   | `~/Library/Application Support/Millennium/plugins`         |
| Linux   | `${XDG_DATA_HOME:-~/.local/share}/millennium/plugins`      |
| Windows | `plugins` inside Millennium's install directory            |

Enable **Overlay Auto-Pin** under Steam → Millennium → Plugins and accept the reload prompt. The build is
unsigned, so Millennium marks it as not trusted. It is plain Lua and JavaScript, so one file works on every OS.

It can run next to Overlay Probe; the probe only watches.

## What it does

- When the overlay opens (Shift+Tab), it looks at Steam's popup windows 0.5 s later and once more 1.5 s after
  that. When a window is created while the overlay is open (you open Notes or the browser), it looks again
  0.6 s and 2.1 s later.
- It finds the Notes window (class `GameNotes`) and the overlay browser (class `OverlayBrowser_Browser`, or the
  CSS-module classes `PinnedViewURLBar` / `OverlayBrowserContainer`) by their page content, not by window name.
- In each, it finds the title bar's pin button (CSS-module class `PinWindowButton`). If the button is visible
  and not already pinned (no `Pinned` class), it clicks it once.
- **Each window is handled at most once.** If a window is already pinned, it is left alone. If you unpin a
  window, it stays unpinned. A window is only pinned again after the game restarts, or after you close it and
  open it again (Steam then makes a new window).
- It never clicks while the overlay is closed. The button is hidden then, and although a click would still change
  the pin state, Steam would not show the window until the overlay is next opened and closed.
- Everything is wrapped: an error is logged, never thrown into Steam.

Log lines start with `[overlay-autopin]` in the SharedJSContext console, for example:

```
[overlay-autopin] started; auto-pins: Notes, web browser
[overlay-autopin] class names (pin button: class-map, pinned: class-map)
[overlay-autopin] clicked "Pin window to game" on the Notes window (overlay opened +500ms)
[overlay-autopin] Notes window is now pinned
```

`class-map` means the hashed class names came from Millennium's class map (good). `fallback` means the map did
not have them and the hashes seen on one Steam build were used instead (may stop working after a Steam update).

In the SharedJSContext devtools console: `__overlayAutoPin.status()` shows settings, counters, the last pass and
recent log lines; `__overlayAutoPin.run()` runs one pass now (still only clicks while the overlay is open);
`__overlayAutoPin.command('{"cmd":"list"}')` runs a CLI command (see below);
`__overlayAutoPin.stop()` turns it off until Steam restarts.

## Pin and unpin from a terminal

[overlay-pin](https://github.com/Git-North/overlay-pin) is a small Java CLI for this (Java 17+, macOS/Linux/Windows):

```sh
overlay-pin list
overlay-pin pin notes
overlay-pin unpin browser
```

It works for all six pinnable windows (Notes, browser, Achievements, Timer, Guides, Discussions), also while the
overlay is closed: the plugin then flashes the overlay open and shut so Steam shows the change. The backend
listens on a Unix-domain socket for it (`backend/cli_socket.lua`, log line
`overlay-autopin: cli socket listening on ...`). Auto-pin never undoes a change made with the CLI.

## Settings

`backend/autopin_settings.lua`:

```lua
return {
    notes   = true,   -- the overlay's Notes window
    browser = true,   -- the overlay's web browser window
}
```

Set one to `false` and rebuild (see below). Anything that is not exactly `true` or `false` counts as `true`. If
the backend cannot be reached, both windows are auto-pinned.

## Limits

- **Only works while the overlay is open.** While the overlay is closed, Steam hides the pin button. Clicking it
  still pins the window, but Steam only decides which windows to show over the game when the overlay closes, so the
  window would stay hidden until the next Shift+Tab. A window opened by something else while the overlay is closed
  is therefore pinned the next time you open the overlay.
- **Class names may change with Steam updates.** The window markers `GameNotes` and `OverlayBrowser_Browser` are
  plain class names today. The CSS-module names (`PinWindowButton`, `Pinned`,
  `PinnedViewURLBar`, `OverlayBrowserContainer`) are looked up through Millennium's class map; only the two
  pin-button hashes have a fallback (`_3EcEdRFCaMHk3xQ16qirtm`, `_1dJ6yrpvLYTTBOt2IhFPua`, from one publicbeta
  build). If Valve renames the classes or changes the title bar, it silently finds nothing; the log and
  `status()` show what it skipped.
- If a click does not result in a pinned window, it logs a warning and does **not** try that window again.
- The "game restarted" reset matches the app id the overlay reported. For non-Steam shortcuts the two ids may
  differ; closing and reopening the window still resets it.
- Only Notes and the web browser. Other overlay windows are never touched.
- **Untested in real Steam.**

## Testing it in Steam

1. Install, enable, start a game, press Shift+Tab, open Notes and the web browser. Both should get pinned
   within about 2 seconds. Check the console lines above.
2. Unpin Notes yourself, close the overlay, open it again: Notes must stay unpinned.
3. Close Notes, open it again: it gets pinned again.
4. Quit and restart the game: windows are pinned again.

If nothing happens, run `__overlayAutoPin.status()` in the SharedJSContext console and look at `lastPass.skipped`
and `log`.

## Build from source

The `.star` in `dist/` is already built. Rebuild only after changing code or settings:

```sh
starlight pack -o dist     # writes dist/dev.local.overlay-autopin.star (the dist folder must exist)
starlight verify dist/dev.local.overlay-autopin.star
```

Always pass `-o dist`. The `output_path = "auto"` in `millennium.toml` installs straight into the plugins
folder, which starlight supports on Linux and Windows only, not macOS. Where `starlight` comes from is the same
as for the probe (see the root [README](../README.md#build-from-source-optional)): `npm install && npm run build`
on x64 Linux/Windows, or the Millennium fork's `starlight/` built with `cargo build --release` elsewhere.

The shipped file was packed with starlight built from the `starlight-macos` branch of the Millennium fork
(Linux build, no lint warnings), passed `starlight verify`, and its packed `bundle.js` was run against the same
mocks as the tests below.

## Tests

```sh
cd tests
npm install
npm test                               # auto-pinner in jsdom, entry wiring
pip install lupa && npm run test:lua   # the Lua backend under LuaJIT
LUAJIT=/path/to/luajit OVERLAY_PIN_JAR=/path/to/overlay-pin.jar npm run test:socket   # CLI socket, real LuaJIT
```

The jsdom tests imitate Steam's popups: `g_PopupManager.GetPopups()` returns an iterator, the pin button has
no listener of its own and is handled by a React-style delegated `onClick` on the root, which toggles `Pinned`.
They cover Notes vs browser detection, already pinned, hidden or zero-size buttons, user unpin, window reopen,
game restart, a missing class map (hashed fallback), popups with no window or an unreadable document, a broken
`g_PopupManager`, settings, and stop/reload.
