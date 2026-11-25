# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Two independent Millennium plugins (Steam client mods: TypeScript frontend + Lua backend, packed into one `.star`
file by `starlight`). Both target Steam's in-game overlay (Shift+Tab) and its "Pin window to game" feature.

- **Repo root = Overlay Probe** (`dev.local.overlay-probe`): a *read-only* plugin that maps what the overlay
  exposes and writes privacy-filtered reports to `~/millennium-overlay-probe/`. Its findings are the basis for
  autopin. Don't change its behaviour.
- **`autopin/` = Overlay Auto-Pin** (`dev.local.overlay-autopin`): pins overlay windows. It auto-pins Notes and
  the browser while the overlay is open, and handles pin/unpin requests from the
  [overlay-pin](https://github.com/Git-North/overlay-pin) Java CLI, a separate repo (`~/.gits/overlay-pin`).

## Commands

Run each plugin's commands in its own folder: the repo root for the probe, `autopin/` for Auto-Pin.

```sh
# pack (both plugins): ALWAYS pass -o dist. output_path="auto" in millennium.toml does not work on macOS.
starlight pack -o dist
starlight verify dist/<plugin-id>.star

# tests (each plugin has its own tests/ with its own package.json)
cd tests && npm ci && npm test                              # jsdom + node:test via tsx
npx tsx --test --test-name-pattern "user unpins" autopin.test.ts   # one test
npm run test:lua                                            # Lua backend under LuaJIT via python `lupa`
LUAJIT=/path/to/luajit OVERLAY_PIN_JAR=/path/to/overlay-pin.jar npm run test:socket   # autopin only: real socket + CLI
```

- `@steambrew/starlight` from npm (`npm run build`) only ships x64 Linux/Windows binaries. On this Apple Silicon
  Mac, use the starlight built from the Millennium fork (`Git-North/Millennium`, branch `starlight-macos`,
  `cargo build --release` in `starlight/`). A copy is at `../tools/starlight` next to this repo.
- `test:socket` needs real LuaJIT (lupa's macOS wheels lack it): build it from
  `~/.gits/Millennium/thirdparty/forks/luajit/src` with `make`, and build the jar with `./build.sh` in the
  overlay-pin repo.
- `dist/*.star` is committed and is what users install. Repack it after any code or settings change, and keep it
  in sync with the source. Comment-only changes don't need a repack.

## Architecture (autopin)

- `frontend/index.tsx`: Millennium glue only. `definePlugin` builds the auto-pinner and the remote with real
  globals (`SteamClient`, `window`, `classMapList`, `Millennium.AddWindowCreateHook`, `backend.get_settings`) and
  exposes `window.__overlayAutoPin`. **Named exports land on `PLUGIN_LIST[plugin]`**: `remoteCommand` is how the
  Lua backend calls into the frontend.
- `frontend/autopin.ts`: all logic, with Steam passed in through an `env` object so jsdom tests can fake it
  (`createAutoPin`, `popupList`, `identifyWindow`, `findPinButton`, `isVisible`). Passes run 0.5 s/2.0 s after the
  overlay opens and 0.6 s/2.1 s after a window is created. Each window instance (keyed by its `window` object) is
  handled at most once, so a user unpin is respected until the window is reopened or the game restarts.
- `frontend/remote.ts`: one JSON request in, one JSON answer out (`list`, `status`, `pin`/`unpin`/`toggle`
  `<window|all>`). Windows it changes are marked handled, so auto-pin never undoes them.
- `backend/cli_socket.lua`: AF_UNIX server written with LuaJIT `ffi` (libc on macOS/Linux, ws2_32 on Windows),
  driven by Millennium's `millennium.start_coroutine` and `millennium.yield_readable(fd)`. Each request line is
  forwarded with `millennium.call_frontend_method("remoteCommand", {line})`. `backend/rpc_functions.lua` holds the
  `---@ffi` functions the frontend calls (`get_settings`, which reads `autopin_settings.lua`).
- Tests: `tests/helpers.ts` `makePopupWindow` imitates a Steam popup. Its pin button has no listener of its own;
  a React-style delegated `onClick` on the root toggles `Pinned`. `entry.test.ts` bundles the real `index.tsx` with
  esbuild, using stubs for `millennium` and `react/jsx-runtime`, and runs it in a `vm` context.

The probe's `frontend/probe/` has two scan paths. `targets.ts` uses CDP (Millennium's `ChromeDevToolsProtocol`).
`popup-scan.ts` reads popup windows directly, because on macOS the overlay windows appear in CDP as `about://`
and get skipped. `scanner-source.ts` is the DOM scanner kept as a plain JS **string**, so the bundler can't rewrite
it before it is injected into other pages. Privacy filtering lives in `util.ts`, and the backend only writes inside
`~/millennium-overlay-probe`.

## How Steam's overlay works (verified in real Steam, 2026-11-25)

- Overlay windows are same-origin popups of SharedJSContext. `g_PopupManager.GetPopups()` returns an
  **iterator**: use `Array.from`, never `Object.values`.
- Identify a window by the plain class on its `div.PopupFullWindow`. That class is Steam's popup name:
  `GameNotes`, `OverlayBrowser_Browser`, `Achievements`, `OverlayTimer`, `OverlayBrowser_Guides`,
  `OverlayBrowser_Discussions`. These six are the only pinnable windows; Friends is not. `PinnedViewURLBar` only
  exists in the pinned view (overlay closed).
- Hashed CSS-module names (`PinWindowButton`, `Pinned`) come from Millennium's `classMapList`. Take `Pinned` from
  the same module as `PinWindowButton`; the hard-coded hashes are only a fallback for one build.
- The pin button calls `popupWindow.SteamClient.Overlay.SetWindowPinned(bool)` and updates Steam's own store.
  `element.click()` reaches it through React's delegated handler, even while the overlay is closed and the button
  is `visibility:hidden`.
- With the overlay closed, Steam only decides which windows to show when the overlay *closes*. To make a pin show
  without the user pressing Shift+Tab, call `SteamClient.Overlay.SetOverlayState(gameid, 2)`, then
  `SetOverlayState(gameid, 0)` as soon as `RegisterForOverlayActivated` reports active (a ~6 ms flash). Mode
  values: Hidden=0, Notification=1, Overlay=2. `ShowWindow`/`BringToFront`/`popup.Show()` don't work.
- Steam's UI source, for reverse engineering: `~/Library/Application Support/Steam/Steam.AppBundle/Steam/Contents/MacOS/steamui/sp.js`.
  Steam has no FPS value that plugins can read.

## Testing in real Steam (Apple Silicon macOS, Steam publicbeta, Millennium lbk-macos fork)

- Install: copy the `.star` into `~/Library/Application Support/Millennium/plugins/`. With Steam off, a plugin
  can be enabled by adding its id to `plugins.enabledPlugins` in `~/Library/Application Support/Millennium/config.json`.
- Steam runs with `--remote-debugging-pipe`, so there's no CDP port and `__overlayAutoPin.status()` can't be called
  from outside. Frontend logs land in `~/Library/Application Support/Steam/logs/webhelper_js.txt`
  (`grep "autopin]"`).
- Steam's own windows are drawn by Steam Helper, which computer use can't grant. The game window, and the overlay
  inside it, can be captured once the game is frontmost. Test game: Cyberpunk 2077 (app 1091500, native macOS).

## Gotchas

- Starlight's Lua parser rejects `goto`.
- `millennium.start_coroutine` / `millennium.yield_readable` keep only a raw `lua_State*` (no registry reference).
  Keep every coroutine you hand them referenced from Lua until it finishes (`spawn()` and its `live` table in
  `cli_socket.lua`). Otherwise a parked coroutine is garbage-collected and Millennium resumes freed memory: the
  backend segfaulted in `lj_str_new` in real Steam after ~15 CLI requests. `cli_socket_test.lua`'s fake loop holds
  coroutines weakly and forces a GC each pass to catch this.
- In `cli_socket.lua`, never close a fd that's still in Millennium's poll set: POLLNVAL never resumes the
  coroutine, so the loop spins. On macOS, `SO_NOSIGPIPE` must also be set on the listener (setting it on an
  already-disconnected client fails and leads to SIGPIPE).
- `overlay-probe` scans at most 12 popups per scan (`maxPopupsPerScan`), so later popups are missed.

## Working rules (from the user)

- Ask before restarting Steam. A scripted restart has crashed Millennium before.
- Don't touch `main` or open PRs unless asked. Show GitHub-changing commands first. No GitHub Actions (private
  repo, cost).
- Don't push anything outside this repo.
- Branches: `autopin` (released as `autopin-v0.1.0-pre`), `autopin-cli` (CLI support, draft PR into `autopin`),
  and `exp/closed-overlay-pin` (local-only experiments, never push).
