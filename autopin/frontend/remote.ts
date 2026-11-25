/**
 * Remote control: pin and unpin overlay windows on request (the overlay-pin CLI, through the Lua backend's
 * socket). One request is one JSON object, the answer is one JSON object, both as strings.
 *
 *   {"cmd":"list"}                                   which pinnable windows exist and whether they are pinned
 *   {"cmd":"status"}                                 plugin state
 *   {"cmd":"pin"|"unpin"|"toggle","window":"notes"}  window: a name from WINDOW_NAMES, or "all"
 *       "refresh": false                             do not flash the overlay when it is closed (see below)
 *
 * How a pin works (learned from experiments 1-4 in real Steam, 2026-11-25):
 * - Clicking the title bar's pin button reaches React and toggles the pin, also while the overlay is closed and
 *   the button is hidden.
 * - With the overlay closed, Steam only decides which windows to show over the game when the overlay closes.
 *   So after a change with the overlay closed, the overlay is opened from code (SetOverlayState(game, 2)) and
 *   closed again (SetOverlayState(game, 0)) as soon as Steam reports it open. The flash measured ~6 ms.
 * - A window changed here is marked as handled for auto-pin, so auto-pin never undoes the change.
 * - Only windows that exist can be pinned: the user has to have opened them in the overlay once.
 */
import { errText, findPinButton, identifyWindow, isPinned, popupList, resolveTokens, windowOf } from './autopin';
import type { AutoPin, ClassTokens, Timers } from './autopin';

/** Pinnable overlay windows and the plain class Steam puts on their div.PopupFullWindow (the popup's strName). */
export const WINDOW_CLASSES = {
	notes: 'GameNotes',
	browser: 'OverlayBrowser_Browser',
	achievements: 'Achievements',
	timer: 'OverlayTimer',
	guides: 'OverlayBrowser_Guides',
	discussions: 'OverlayBrowser_Discussions',
} as const;

export type PinnableWindow = keyof typeof WINDOW_CLASSES;
export const WINDOW_NAMES = Object.keys(WINDOW_CLASSES) as PinnableWindow[];

export interface RemoteEnv {
	steamClient: any;
	win: any;
	autopin: AutoPin;
	getClassModules?: () => unknown;
	timers: Timers;
	now?: () => number;
	log?: (...a: unknown[]) => void;
}

export interface RemoteOptions {
	/** wait after a click before reading the new pin state */
	verifyDelayMs: number;
	/** how long to wait for Steam to report the code-opened overlay as open */
	refreshTimeoutMs: number;
	/** a late "overlay open" after a timed-out refresh is still closed within this window */
	lateCloseMs: number;
	/** after this plugin closes the overlay, treat it as closed for this long or until Steam reports it closed */
	closingMs: number;
}

export const DEFAULT_REMOTE_OPTIONS: RemoteOptions = { verifyDelayMs: 400, refreshTimeoutMs: 2000, lateCloseMs: 4000, closingMs: 2000 };

interface Found {
	window: PinnableWindow;
	w: any;
	button: any;
}

export interface WindowResult {
	window: PinnableWindow;
	before: boolean;
	pinned: boolean;
	changed: boolean;
	error?: string;
}

const OVERLAY_HIDDEN = 0;
const OVERLAY_OPEN = 2;

export function createRemote(env: RemoteEnv, overrides: Partial<RemoteOptions> = {}) {
	const opts: RemoteOptions = { ...DEFAULT_REMOTE_OPTIONS, ...overrides };
	const now = env.now ?? (() => Date.now());
	const log = env.log ?? (() => undefined);
	let busy: Promise<unknown> = Promise.resolve();
	/** set while a refresh flash is waiting for Steam to report the overlay open */
	let closeArmedUntil = 0;
	let onOpened: (() => void) | undefined;
	/**
	 * Set when this plugin closes the overlay (the end of a refresh flash), until Steam reports it closed. In between,
	 * Steam still reports the overlay open, but a change made then is not shown when it closes. Found in real Steam:
	 * a second pin sent right after a first one skipped its flash and never appeared.
	 */
	let closingUntil = 0;

	const removeListener = env.autopin.onOverlay((active, appId) => {
		if (!active) {
			closingUntil = 0;
			return;
		}
		// 0 = no refresh pending: an overlay the user opens is never touched
		if (closeArmedUntil === 0 || now() > closeArmedUntil) {
			closingUntil = 0;
			return;
		}
		closeArmedUntil = 0;
		closingUntil = now() + opts.closingMs;
		setOverlay(appId, OVERLAY_HIDDEN);
		const cb = onOpened;
		onOpened = undefined;
		cb?.();
	});

	/** Open as far as a pin change is concerned: Steam says open, and this plugin is not in the middle of closing it. */
	function overlayOpenNow(): boolean {
		const closing = closingUntil !== 0 && now() <= closingUntil;
		return env.autopin.status().overlayOpen && !closing;
	}

	function setOverlay(appId: unknown, state: number): void {
		env.steamClient.Overlay.SetOverlayState(String(appId), state);
	}

	function tokens(): ClassTokens {
		try {
			return resolveTokens(env.getClassModules?.());
		} catch {
			return resolveTokens(undefined);
		}
	}

	function kindOf(doc: any, t: ClassTokens): PinnableWindow | undefined {
		for (const full of Array.from(doc.getElementsByClassName('PopupFullWindow')) as any[]) {
			for (const name of WINDOW_NAMES) if (full.classList?.contains(WINDOW_CLASSES[name])) return name;
		}
		// older markup: Notes / browser found by the CSS-module classes auto-pin knows
		return identifyWindow(doc, t);
	}

	function scan(): Found[] {
		const t = tokens();
		const popups = popupList(env.win);
		if (!popups) throw new Error('cannot list Steam popups (g_PopupManager.GetPopups() unavailable)');
		const found: Found[] = [];
		for (const popup of popups) {
			try {
				const w = windowOf(popup);
				if (!w || w.closed || !w.document?.getElementsByClassName) continue;
				const kind = kindOf(w.document, t);
				if (!kind) continue;
				found.push({ window: kind, w, button: findPinButton(w.document, t) });
			} catch {
				/* unreadable popup: skip */
			}
		}
		return found;
	}

	function sleep(ms: number): Promise<void> {
		return new Promise((resolve) => env.timers.setTimeout(resolve, ms));
	}

	/** Open the overlay from code and close it as soon as Steam reports it open. */
	function refresh(appId: unknown): Promise<{ refreshed: boolean; refreshError?: string }> {
		return new Promise((resolve) => {
			let settled = false;
			let timer: unknown;
			const done = (r: { refreshed: boolean; refreshError?: string }) => {
				if (settled) return;
				settled = true;
				if (onOpened === mine) onOpened = undefined;
				try {
					env.timers.clearTimeout(timer);
				} catch {
					/* best effort */
				}
				resolve(r);
			};
			const mine = () => done({ refreshed: true });
			onOpened = mine;
			closeArmedUntil = now() + opts.lateCloseMs;
			timer = env.timers.setTimeout(
				() => done({ refreshed: false, refreshError: `Steam did not report the overlay open within ${opts.refreshTimeoutMs} ms` }),
				opts.refreshTimeoutMs,
			);
			try {
				setOverlay(appId, OVERLAY_OPEN);
			} catch (e) {
				closeArmedUntil = 0;
				done({ refreshed: false, refreshError: `SetOverlayState failed: ${errText(e)}` });
			}
		});
	}

	function pickTargets(found: Found[], target: unknown, cmd: string): Found[] {
		if (target === 'all') {
			if (cmd === 'toggle') throw new Error('toggle needs one window, not "all"');
			return found;
		}
		if (typeof target !== 'string' || !(WINDOW_NAMES as string[]).includes(target)) {
			throw new Error(`unknown window ${JSON.stringify(target)}; use one of: ${WINDOW_NAMES.join(', ')}, all`);
		}
		const hits = found.filter((f) => f.window === target);
		if (hits.length === 0) throw new Error(`no ${target} window is open; open it once in the overlay (Shift+Tab)`);
		return hits;
	}

	async function change(req: any): Promise<object> {
		const cmd: string = req.cmd;
		const status = env.autopin.status();
		const openAtStart = overlayOpenNow();
		const found = scan();
		const targets = pickTargets(found, req.window, cmd);
		const t = tokens();

		const results: WindowResult[] = [];
		const clicked: Array<{ f: Found; r: WindowResult }> = [];
		for (const f of targets) {
			if (!f.button) {
				results.push({ window: f.window, before: false, pinned: false, changed: false, error: 'no pin button found' });
				continue;
			}
			const before = isPinned(f.button, t);
			const want = cmd === 'pin' ? true : cmd === 'unpin' ? false : !before;
			const r: WindowResult = { window: f.window, before, pinned: before, changed: false };
			results.push(r);
			if (before === want) continue;
			env.autopin.markManual(f.w, f.window);
			f.button.click();
			clicked.push({ f, r });
			log(`${cmd} ${f.window}: clicked the pin button (overlay ${openAtStart ? 'open' : 'closed'})`);
		}

		if (clicked.length > 0) await sleep(opts.verifyDelayMs);
		for (const { f, r } of clicked) {
			r.pinned = isPinned(f.button, t);
			r.changed = r.pinned !== r.before;
			if (!r.changed) r.error = 'clicked the pin button but the pin state did not change';
		}

		const out: any = { ok: results.every((r) => !r.error), cmd, overlayOpen: openAtStart, results };
		const changed = results.some((r) => r.changed);
		if (changed && !overlayOpenNow()) {
			if (req.refresh === false) out.refreshed = false;
			else if (status.appId === undefined || status.appId === null) {
				out.refreshed = false;
				out.refreshError = 'no running game known; the change shows the next time the overlay closes';
			} else Object.assign(out, await refresh(status.appId));
		}
		if (!out.ok) out.error = results.filter((r) => r.error).map((r) => `${r.window}: ${r.error}`).join('; ');
		return out;
	}

	function list(): object {
		const status = env.autopin.status();
		const t = tokens();
		return {
			ok: true,
			overlayOpen: status.overlayOpen,
			appId: status.appId ?? null,
			windows: scan().map((f) => ({ window: f.window, pinned: f.button ? isPinned(f.button, t) : false, pinButton: !!f.button })),
		};
	}

	async function handle(req: any): Promise<object> {
		if (!req || typeof req !== 'object') throw new Error('request must be a JSON object');
		switch (req.cmd) {
			case 'list':
				return list();
			case 'status': {
				const s = env.autopin.status();
				return {
					ok: true,
					started: s.started,
					stopped: s.stopped,
					overlayOpen: s.overlayOpen,
					appId: s.appId ?? null,
					settings: s.settings,
					clicks: s.clicks,
					windows: WINDOW_NAMES,
					log: s.log.slice(-10),
				};
			}
			case 'pin':
			case 'unpin':
			case 'toggle':
				return change(req);
			default:
				throw new Error(`unknown command ${JSON.stringify(req.cmd)}; use list, status, pin, unpin or toggle`);
		}
	}

	return {
		/** One request as a JSON string; always resolves to a JSON string, never throws. Requests run one at a time. */
		command(line: string): Promise<string> {
			const run = busy.then(async () => {
				try {
					return JSON.stringify(await handle(JSON.parse(line)));
				} catch (e) {
					return JSON.stringify({ ok: false, error: e instanceof SyntaxError ? `bad JSON: ${e.message}` : e instanceof Error ? e.message : errText(e) });
				}
			});
			busy = run.catch(() => undefined);
			return run;
		},
		stop() {
			removeListener();
			onOpened = undefined;
			closeArmedUntil = 0;
			closingUntil = 0;
		},
	};
}

export type Remote = ReturnType<typeof createRemote>;
