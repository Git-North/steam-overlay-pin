# Overlay Probe

A **read-only** Millennium plugin that records what Steam's in-game overlay (Shift+Tab: Notes, web
browser, guides, ...) exposes to a plugin. Run it once, send back the report files, and they show
whether pinning an overlay window can be automated and which hook to use.

It never clicks, pins, moves or changes anything. It only looks and writes files.

A second plugin built on its findings, **[Overlay Auto-Pin](autopin/README.md)** (`autopin/`), pins the
overlay's Notes and web browser windows automatically. It is separate; the probe is unchanged.

## What it finds out

- Does any `SteamClient.*` function have to do with pinning? (Typings list none, so it lists what exists at runtime.)
- Which overlay windows exist (Chrome DevTools targets and Steam's popup manager), and can a plugin reach them?
- What does the pin control look like in the DOM: class names, React handlers, owning components?
- Is the pin state stored (localStorage key names and value *shapes*)?
- What do overlay open/close and game start/stop look like as events?

## Install

The plugin is already built: `dist/dev.local.overlay-probe.star`. It is plain Lua plus JavaScript, so the
same file works on every OS. Copy that one file into Millennium's plugins folder (Steam → Millennium →
Plugins has a button that opens it):

| OS      | plugins folder                                             |
| ------- | ---------------------------------------------------------- |
| macOS   | `~/Library/Application Support/Millennium/plugins`         |
| Linux   | `${XDG_DATA_HOME:-~/.local/share}/millennium/plugins`      |
| Windows | `plugins` inside Millennium's install directory            |

Then enable **Overlay Probe** under Steam → Millennium → Plugins and accept the reload prompt.
The build is unsigned, so Millennium flags it as not trusted. Loading is not blocked by that flag in the
Millennium fork I checked.

## Build from source (optional)

Only needed if you change the code. Millennium plugins are TypeScript (frontend) plus Lua (backend), packed
into one `.star` file by `starlight`:

```sh
starlight pack -o dist     # writes dist/dev.local.overlay-probe.star (the dist folder must exist)
```

Always pass `-o`. The `output_path = "auto"` in `millennium.toml` installs straight into the plugins folder,
but starlight supports that on Linux and Windows only, not macOS.

Where `starlight` comes from depends on your CPU:

- **x64 Linux or Windows:** `npm install`, then `npm run build`. The npm package `@steambrew/starlight`
  ships binaries for those two platforms only.
- **Apple Silicon macOS or ARM Linux (such as Asahi):** the npm package has no binary for you, so
  `npm install`/`npm run build` will not work. Build starlight from the Millennium fork instead (it is Rust:
  `cargo build --release` inside the fork's `starlight/` folder; the fork's `.github/docs/BUILDING_STARLIGHT.md`
  documents Linux and Windows only, and I could not test a macOS build) and run
  `<fork>/starlight/target/release/starlight pack -o dist` from this folder.

`starlight verify dist/dev.local.overlay-probe.star` checks a built file's structure and checksums.

## Run it

1. Start any game (a Steam game or a non-Steam shortcut) and let it run for about 30 seconds.
2. Press Shift+Tab. Open **Notes**, pin it. Open the **web browser**, pin it if it can be pinned.
3. Close the overlay (Shift+Tab), wait a few seconds, open it again, unpin, close it.
4. Quit the game.
5. Send back everything in `~/millennium-overlay-probe/`.

Scans run by themselves at startup, 0.6 s and 2.5 s after the overlay opens, 0.3 s and 1.5 s after it
closes, 10 s and 30 s after a game starts, and 1 s after it stops. Opening or closing windows triggers one
more. At startup the window-create hook replays every window Steam already has, so expect a burst of
`window-created` events at the beginning of `events.ndjson`.

## Reports

All in `~/millennium-overlay-probe/` (on Windows: `%USERPROFILE%\millennium-overlay-probe`).

| File                  | Contents                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| `00-static.json`      | `SteamClient` module and function names, pin/overlay-looking candidates, window globals, popup-manager shape, class-name hits |
| `events.ndjson`       | One JSON line per event: overlay activated, overlay requests, app start/stop, window created   |
| `scan-NNNN-<why>.json`| Overlay browser info, all DevTools targets, popups, the shared context, and a DOM scan of each Steam UI page |

The DOM scan lists elements whose class, id, label or data attributes mention pin, overlay, notes,
opacity, inplace or dock, or whose hashed class belongs to a known name. Per element it records: tag,
class names, readable class names, id, geometry, visibility, React prop and handler **names**, owning
React component names, and a short ancestor path.

## Privacy

Reports are meant to be pasted into chats, so they are built never to contain what you typed or browsed:

- **No page text.** Labels (aria-label, title, short text, document title) are kept only if they are made
  entirely of ordinary UI words such as "Pin window" or "Web Browser". Anything else is reduced to its
  length, e.g. `[text:13]`. Digits, URLs, non-English text and long strings never pass. If your Steam UI is
  not in English, labels show as `[text:N]`; class names and handler names still identify the controls.
- **No browsing data.** Pages that are not Steam's own appear as `[external]` with the host hidden
  (`https://[host]`); Valve-owned hosts keep their origin. Paths, queries and fragments are always dropped.
  Overlay requests keep only a dialog name or a masked origin.
- **No stored values.** localStorage appears as key names and value shapes only. Keys that are not plain
  identifiers become `[key:N]`.
- **Only numbers, booleans and ids from `GetOverlayBrowserInfo()`**; its text fields are reduced to their length.
- **App ids (numbers) of the games you run** do appear in events and scans.

Look through the files before you share them anyway.

## Limits

- At most 60 scans per session, 2 MiB per file write, 64 MiB per session.
- The Lua backend writes only inside `millennium-overlay-probe`; file names are sanitised.
- DevTools access goes through Millennium's `ChromeDevToolsProtocol`. If it refuses `Target.attachToTarget`
  or `Runtime.evaluate`, the scan files say so in `errors`. That is itself a result.

## Devtools helpers

In the SharedJSContext console: `__overlayProbe.scan("my label")` runs a scan now, `__overlayProbe.status()`
shows counters and problems, `__overlayProbe.stop()` stops the probe.

## Tests

```sh
cd tests
npm install
npm test                               # DOM scanner in jsdom, fake DevTools, probe flow, entry file
pip install lupa && npm run test:lua   # the Lua backend under LuaJIT
```

Everything was tested against mocks only: a jsdom page, a fake DevTools endpoint and a fake `SteamClient`.
The `.star` in `dist/` was packed with the Millennium fork's own starlight (built from source, no lint
complaints), accepted by its `starlight verify`, decoded with a re-implementation of the fork's `.star` reader,
and its bundled JavaScript was run in a mocked Steam context. Nothing has run in real Steam yet, which is what
this probe is for.
