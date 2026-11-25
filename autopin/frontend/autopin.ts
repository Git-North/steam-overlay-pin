/**
 * Overlay Auto-Pin: clicks Steam's own "Pin window to game" button on the overlay's Notes and web browser
 * windows, once per window instance.
 *
 * How it finds things (learned from overlay-probe runs in real Steam):
 * - Notes and the overlay browser are popups owned by SharedJSContext. g_PopupManager.GetPopups() returns an
 *   ITERATOR of them; each popup's .window is same-origin, so its document can be read and clicked from here.
 * - Notes: the popup's div.PopupFullWindow carries the plain class "GameNotes".
 *   Browser: the same div.PopupFullWindow carries the plain class "OverlayBrowser_Browser". The CSS-module classes
 *   PinnedViewURLBar / OverlayBrowserContainer are also accepted, but PinnedViewURLBar only exists in the pinned
 *   view (overlay closed), so an unpinned browser with the overlay open is found by OverlayBrowser_Browser alone.
 * - Pin button: div.title-area-icon in div.TitleBar > div.title-bar-actions with the CSS-module class
 *   PinWindowButton. When pinned it also has the CSS-module class Pinned. While the overlay is closed the button
 *   is hidden (visibility:hidden). A click still changes the pin state then, but Steam only shows a newly pinned
 *   window the next time the overlay closes, so this plugin clicks only while the overlay is open.
 * - CSS-module class names are hashed per Steam build. They are resolved through Millennium's class map;
 *   the hashes seen on one build are only a fallback.
 *
 * Everything that touches Steam is wrapped: nothing here throws into Steam.
 */

export type WindowKind = 'notes' | 'browser';

export interface AutoPinSettings {
	notes: boolean;
	browser: boolean;
}

export const DEFAULT_SETTINGS: AutoPinSettings = { notes: true, browser: true };

/** Hashed names seen on one Steam build (publicbeta, macOS, 2026). Used only when the class map has no entry. */
export const FALLBACK_HASHES = {
	PinWindowButton: '_3EcEdRFCaMHk3xQ16qirtm',
	Pinned: '_1dJ6yrpvLYTTBOt2IhFPua',
};

export const LOG_PREFIX = '[overlay-autopin]';

export interface Timers {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface AutoPinEnv {
	steamClient: any;
	/** SharedJSContext's window (holds g_PopupManager) */
	win: any;
	addWindowCreateHook?: (cb: (ctx: any) => void) => void;
	/** Millennium's classMapList: readable-name -> hashed-name modules */
	getClassModules?: () => unknown;
	/** Settings from the backend; may reject or return junk, defaults are used then */
	loadSettings?: () => Promise<unknown>;
	timers: Timers;
	now?: () => number;
	console?: { log: (...a: any[]) => void; warn: (...a: any[]) => void };
}

export interface AutoPinOptions {
	/** passes after the overlay opens: a short delay, then once more ~1.5 s later */
	overlayOpenDelaysMs: number[];
	/** passes after a window is created while the overlay is open (debounced) */
	windowCreatedDelaysMs: number[];
	/** how long after a click to check that the window really became pinned */
	verifyDelayMs: number;
	settingsTimeoutMs: number;
}

export const DEFAULT_OPTIONS: AutoPinOptions = {
	overlayOpenDelaysMs: [500, 2000],
	windowCreatedDelaysMs: [600, 2100],
	verifyDelayMs: 400,
	settingsTimeoutMs: 3000,
};

export function errText(e: unknown): string {
	try {
		if (e instanceof Error) return `${e.name}: ${e.message}`;
		return String(e);
	} catch {
		return '[unprintable error]';
	}
}

/** Accept only real booleans for known keys; everything else falls back to the default. */
export function parseSettings(raw: unknown): AutoPinSettings {
	let value: any = raw;
	if (typeof value === 'string') {
		try {
			value = JSON.parse(value);
		} catch {
			value = undefined;
		}
	}
	const out: AutoPinSettings = { ...DEFAULT_SETTINGS };
	if (value && typeof value === 'object') {
		for (const key of Object.keys(DEFAULT_SETTINGS) as WindowKind[]) {
			if (typeof value[key] === 'boolean') out[key] = value[key];
		}
	}
	return out;
}

/* ------------------------------------------------------------------ class names */

export interface ClassTokens {
	pinButton: string[];
	pinned: string[];
	notes: string[];
	browser: string[];
	/** where pinButton / pinned came from, for the log */
	source: { pinButton: 'class-map' | 'fallback'; pinned: 'class-map' | 'fallback' };
}

function moduleList(raw: unknown): Array<Record<string, unknown>> {
	try {
		if (Array.isArray(raw)) return raw;
		if (raw && typeof raw === 'object') return Object.values(raw as object);
	} catch {
		/* unreadable class map */
	}
	return [];
}

function addToken(list: string[], token: unknown): void {
	if (typeof token === 'string' && /^[A-Za-z_-][\w-]{0,99}$/.test(token) && !list.includes(token)) list.push(token);
}

/**
 * Resolve the readable class names through Millennium's class map. "Pinned" is a common name, so it is taken
 * from the same module that defines PinWindowButton. The plain names are always included for the window
 * markers, in case Steam renders them unhashed (GameNotes and OverlayBrowser_Browser are unhashed today).
 */
export function resolveTokens(rawModules: unknown): ClassTokens {
	const pinButton: string[] = [];
	const pinned: string[] = [];
	const notes: string[] = ['GameNotes'];
	const browser: string[] = ['OverlayBrowser_Browser', 'PinnedViewURLBar', 'OverlayBrowserContainer'];
	for (const mod of moduleList(rawModules)) {
		try {
			if (!mod || typeof mod !== 'object') continue;
			if (typeof mod.PinWindowButton === 'string') {
				addToken(pinButton, mod.PinWindowButton);
				addToken(pinned, mod.Pinned);
			}
			addToken(notes, mod.GameNotes);
			addToken(browser, mod.PinnedViewURLBar);
			addToken(browser, mod.OverlayBrowserContainer);
		} catch {
			/* a module with a throwing getter: skip it */
		}
	}
	const source = { pinButton: 'class-map' as 'class-map' | 'fallback', pinned: 'class-map' as 'class-map' | 'fallback' };
	if (pinButton.length === 0) {
		pinButton.push(FALLBACK_HASHES.PinWindowButton);
		source.pinButton = 'fallback';
	}
	if (pinned.length === 0) {
		pinned.push(FALLBACK_HASHES.Pinned);
		source.pinned = 'fallback';
	}
	return { pinButton, pinned, notes, browser, source };
}

/* ------------------------------------------------------------------ popups and DOM */

/** g_PopupManager.GetPopups() as an array. Returns null when the popup list cannot be read at all. */
export function popupList(win: any): any[] | null {
	try {
		const pm = win?.g_PopupManager;
		if (!pm) return null;
		const value = typeof pm.GetPopups === 'function' ? pm.GetPopups() : pm.m_mapPopups;
		if (!value) return null;
		// GetPopups() returns an iterator in Steam: Object.values() would list the iterator's methods instead
		if (value instanceof Map) return Array.from(value.values());
		if (Array.isArray(value)) return value;
		if (typeof value[Symbol.iterator] === 'function') return Array.from(value);
		return null;
	} catch {
		return null;
	}
}

export function windowOf(popup: any): any {
	try {
		return popup?.window ?? popup?.m_popup ?? null;
	} catch {
		return null;
	}
}

function hasAnyClass(doc: any, tokens: string[]): boolean {
	return tokens.some((t) => doc.getElementsByClassName(t).length > 0);
}

/** Which overlay window a popup document is, or undefined for anything else. */
export function identifyWindow(doc: any, tokens: ClassTokens): WindowKind | undefined {
	if (hasAnyClass(doc, tokens.notes)) return 'notes';
	if (hasAnyClass(doc, tokens.browser)) return 'browser';
	return undefined;
}

/**
 * The window's pin button. Prefer the one in the title bar; if none is there, accept a single candidate
 * anywhere. Several candidates outside the title bar are ambiguous: return undefined rather than guess.
 */
export function findPinButton(doc: any, tokens: ClassTokens): any {
	const candidates: any[] = [];
	for (const token of tokens.pinButton) {
		for (const el of Array.from(doc.getElementsByClassName(token)) as any[]) if (!candidates.includes(el)) candidates.push(el);
	}
	const inTitleBar = candidates.filter((el) => {
		try {
			return !!el.closest('.title-bar-actions, .TitleBar');
		} catch {
			return false;
		}
	});
	if (inTitleBar.length > 0) return inTitleBar[0];
	return candidates.length === 1 ? candidates[0] : undefined;
}

export function isPinned(el: any, tokens: ClassTokens): boolean {
	return tokens.pinned.some((t) => el.classList.contains(t));
}

/** Rendered and on screen: no hidden ancestor and a non-empty box. */
export function isVisible(el: any, w: any): boolean {
	if (!el?.isConnected) return false;
	const getStyle = typeof w?.getComputedStyle === 'function' ? (n: any) => w.getComputedStyle(n) : undefined;
	for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
		if (node.hidden) return false;
		if (getStyle) {
			const style = getStyle(node);
			if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
		}
	}
	const rect = el.getBoundingClientRect?.();
	return !!rect && rect.width > 0 && rect.height > 0;
}

/* ------------------------------------------------------------------ the auto-pinner */

/** 'manual': pinned or unpinned on request (the CLI); auto-pin then leaves the window alone, like a user unpin. */
export type Outcome = 'pinned' | 'already-pinned' | 'manual';

interface Handled {
	kind: string;
	outcome: Outcome;
	appId: unknown;
}

export interface PassResult {
	reason: string;
	popups: number;
	clicked: WindowKind[];
	skipped: string[];
}

export interface AutoPinStatus {
	started: boolean;
	stopped: boolean;
	overlayOpen: boolean;
	/** the game the overlay last reported, or else the last game that started; undefined when unknown */
	appId: unknown;
	settings: AutoPinSettings;
	handledWindows: number;
	clicks: number;
	lastPass?: PassResult;
	log: string[];
}

export interface AutoPin {
	start(): Promise<void>;
	stop(): void;
	/** Run one pass now. Clicks only while the overlay is open, like the automatic passes. */
	run(reason?: string): PassResult | undefined;
	status(): AutoPinStatus;
	/** A window was pinned or unpinned on request: never auto-pin this window instance afterwards. */
	markManual(w: object, kind: string): void;
	/** Listen to overlay open/close as Steam reports it. Returns a function that removes the listener. */
	onOverlay(fn: (active: boolean, appId: unknown) => void): () => void;
}

export function createAutoPin(env: AutoPinEnv, overrides: Partial<AutoPinOptions> = {}): AutoPin {
	const opts: AutoPinOptions = { ...DEFAULT_OPTIONS, ...overrides };
	const out = env.console ?? { log: () => undefined, warn: () => undefined };

	let started = false;
	let stopped = false;
	let overlayOpen = false;
	let currentAppId: unknown;
	let runningAppId: unknown;
	const overlayListeners = new Set<(active: boolean, appId: unknown) => void>();
	let settings: AutoPinSettings = { ...DEFAULT_SETTINGS };
	let clicks = 0;
	let lastPass: PassResult | undefined;
	let lastTokenSource = '';
	const recent: string[] = [];
	/** window object -> what was done to it. Keyed by window: a closed and reopened window is a new object. */
	const handled = new Map<object, Handled>();
	const openTimers = new Set<unknown>();
	const createdTimers = new Set<unknown>();
	const otherTimers = new Set<unknown>();
	const registrations: Array<{ unregister?: () => void }> = [];

	function remember(line: string): void {
		recent.push(line);
		if (recent.length > 50) recent.shift();
	}
	function log(...parts: unknown[]): void {
		remember(parts.map(String).join(' '));
		try {
			out.log(LOG_PREFIX, ...parts);
		} catch {
			/* console unavailable */
		}
	}
	function warn(...parts: unknown[]): void {
		remember('WARN ' + parts.map(String).join(' '));
		try {
			out.warn(LOG_PREFIX, ...parts);
		} catch {
			/* console unavailable */
		}
	}

	function later(set: Set<unknown>, ms: number, fn: () => void): void {
		try {
			const handle = env.timers.setTimeout(() => {
				set.delete(handle);
				if (stopped) return;
				try {
					fn();
				} catch (e) {
					warn('timer callback failed:', errText(e));
				}
			}, ms);
			set.add(handle);
		} catch (e) {
			warn('cannot schedule a timer:', errText(e));
		}
	}

	function clearTimers(set: Set<unknown>): void {
		for (const handle of set) {
			try {
				env.timers.clearTimeout(handle);
			} catch {
				/* best effort */
			}
		}
		set.clear();
	}

	function label(kind: WindowKind): string {
		return kind === 'notes' ? 'Notes' : 'web browser';
	}

	function verifyLater(kind: WindowKind, button: any, tokens: ClassTokens): void {
		later(otherTimers, opts.verifyDelayMs, () => {
			if (isPinned(button, tokens)) log(`${label(kind)} window is now pinned`);
			else warn(`clicked the pin button of the ${label(kind)} window but it does not show as pinned; not trying again for this window`);
		});
	}

	function pass(reason: string): PassResult {
		const result: PassResult = { reason, popups: 0, clicked: [], skipped: [] };
		lastPass = result;
		if (stopped) return result;
		if (!overlayOpen) {
			result.skipped.push('overlay closed');
			return result;
		}
		if (!settings.notes && !settings.browser) {
			result.skipped.push('all windows disabled in settings');
			return result;
		}

		let tokens: ClassTokens;
		try {
			tokens = resolveTokens(env.getClassModules?.());
		} catch {
			tokens = resolveTokens(undefined);
		}
		const tokenSource = `pin button: ${tokens.source.pinButton}, pinned: ${tokens.source.pinned}`;
		if (tokenSource !== lastTokenSource) {
			lastTokenSource = tokenSource;
			log(`class names (${tokenSource})`);
		}

		const popups = popupList(env.win);
		if (!popups) {
			result.skipped.push('g_PopupManager.GetPopups() unavailable');
			warn('cannot list popups (g_PopupManager.GetPopups() missing or failed)');
			return result;
		}
		result.popups = popups.length;

		const present = new Set<object>();
		for (const popup of popups) {
			try {
				const w = windowOf(popup);
				if (!w) {
					result.skipped.push('popup without window');
					continue;
				}
				present.add(w);
				if (w.closed) continue;
				const doc = w.document;
				if (!doc || typeof doc.getElementsByClassName !== 'function') continue;

				const kind = identifyWindow(doc, tokens);
				if (!kind) continue;
				if (!settings[kind]) {
					result.skipped.push(`${kind}: disabled in settings`);
					continue;
				}
				const done = handled.get(w);
				if (done) {
					result.skipped.push(`${kind}: already handled (${done.outcome})`);
					continue;
				}

				const button = findPinButton(doc, tokens);
				if (!button) {
					result.skipped.push(`${kind}: no pin button`);
					continue;
				}
				if (isPinned(button, tokens)) {
					handled.set(w, { kind, outcome: 'already-pinned', appId: currentAppId });
					result.skipped.push(`${kind}: already pinned`);
					log(`${label(kind)} window is already pinned; leaving it alone`);
					continue;
				}
				if (!isVisible(button, w)) {
					result.skipped.push(`${kind}: pin button not visible`);
					continue;
				}

				// Mark first: whatever the click does, this window instance is never clicked again.
				handled.set(w, { kind, outcome: 'pinned', appId: currentAppId });
				button.click();
				clicks++;
				result.clicked.push(kind);
				log(`clicked "Pin window to game" on the ${label(kind)} window (${reason})`);
				verifyLater(kind, button, tokens);
			} catch (e) {
				result.skipped.push(`error: ${errText(e)}`);
				warn('popup check failed:', errText(e));
			}
		}

		// Forget windows that are gone, so a closed and reopened window counts as new (and nothing leaks).
		for (const w of Array.from(handled.keys())) if (!present.has(w)) handled.delete(w);
		return result;
	}

	function safePass(reason: string): void {
		try {
			pass(reason);
		} catch (e) {
			warn(`pass "${reason}" failed:`, errText(e));
		}
	}

	function onOverlayActivated(_pid: unknown, appId: unknown, active: unknown): void {
		try {
			if (stopped) return;
			if (active) {
				overlayOpen = true;
				currentAppId = appId;
				clearTimers(openTimers);
				for (const ms of opts.overlayOpenDelaysMs) later(openTimers, ms, () => safePass(`overlay opened +${ms}ms`));
			} else {
				overlayOpen = false;
				clearTimers(openTimers);
				clearTimers(createdTimers);
			}
		} catch (e) {
			warn('overlay handler failed:', errText(e));
		}
		for (const fn of Array.from(overlayListeners)) {
			try {
				fn(!!active, appId);
			} catch (e) {
				warn('overlay listener failed:', errText(e));
			}
		}
	}

	function onWindowCreated(): void {
		try {
			if (stopped || !overlayOpen) return;
			clearTimers(createdTimers);
			for (const ms of opts.windowCreatedDelaysMs) later(createdTimers, ms, () => safePass(`window created +${ms}ms`));
		} catch (e) {
			warn('window-create handler failed:', errText(e));
		}
	}

	/** A game started or stopped: its windows may be auto-pinned again. */
	function onAppLifetime(n: any): void {
		try {
			if (stopped) return;
			const appId = n?.unAppID;
			if (n?.bRunning) runningAppId = appId;
			else if (runningAppId === appId) runningAppId = undefined;
			const stoppedCurrent = !n?.bRunning && currentAppId !== undefined && String(currentAppId) === String(appId);
			let forgotten = 0;
			for (const [w, h] of Array.from(handled.entries())) {
				if (h.appId === appId || h.appId === undefined) {
					handled.delete(w);
					forgotten++;
				}
			}
			if (forgotten > 0) log(`game ${n?.bRunning ? 'started' : 'stopped'}: windows may be auto-pinned again`);
			if (stoppedCurrent) currentAppId = undefined;
		} catch (e) {
			warn('app lifetime handler failed:', errText(e));
		}
	}

	function register(name: string, fn: () => any): void {
		try {
			const handle = fn();
			if (handle && typeof handle === 'object') registrations.push(handle);
		} catch (e) {
			warn(`cannot register ${name}:`, errText(e));
		}
	}

	async function loadSettings(): Promise<void> {
		if (!env.loadSettings) return;
		try {
			const raw = await new Promise<unknown>((resolve, reject) => {
				later(otherTimers, opts.settingsTimeoutMs, () => reject(new Error('timed out')));
				Promise.resolve()
					.then(() => env.loadSettings?.())
					.then(resolve, reject);
			});
			settings = parseSettings(raw);
		} catch (e) {
			settings = { ...DEFAULT_SETTINGS };
			warn('cannot read settings from the backend, using defaults:', errText(e));
		}
	}

	return {
		async start() {
			if (started || stopped) return;
			started = true;
			try {
				await loadSettings();
				if (stopped) return;
				const sc = env.steamClient;
				register('Overlay.RegisterForOverlayActivated', () => sc.Overlay.RegisterForOverlayActivated(onOverlayActivated));
				register('GameSessions.RegisterForAppLifetimeNotifications', () =>
					sc.GameSessions.RegisterForAppLifetimeNotifications(onAppLifetime),
				);
				if (typeof env.addWindowCreateHook === 'function') register('Millennium.AddWindowCreateHook', () => env.addWindowCreateHook?.(onWindowCreated));
				else warn('Millennium.AddWindowCreateHook unavailable; windows opened while the overlay is open are only seen by the overlay-open passes');
				const which = (Object.keys(settings) as WindowKind[]).filter((k) => settings[k]).map(label);
				log(`started; auto-pins: ${which.length ? which.join(', ') : 'nothing (all disabled)'}`);
			} catch (e) {
				warn('start failed:', errText(e));
			}
		},

		stop() {
			stopped = true;
			clearTimers(openTimers);
			clearTimers(createdTimers);
			clearTimers(otherTimers);
			for (const reg of registrations.splice(0)) {
				try {
					reg.unregister?.();
				} catch {
					/* best effort */
				}
			}
			handled.clear();
			overlayListeners.clear();
		},

		markManual(w, kind) {
			try {
				if (w && typeof w === 'object') handled.set(w, { kind, outcome: 'manual', appId: currentAppId });
			} catch {
				/* best effort */
			}
		},

		onOverlay(fn) {
			overlayListeners.add(fn);
			return () => {
				overlayListeners.delete(fn);
			};
		},

		run(reason = 'manual') {
			try {
				return pass(reason);
			} catch (e) {
				warn('manual pass failed:', errText(e));
				return undefined;
			}
		},

		status() {
			return {
				started,
				stopped,
				overlayOpen,
				appId: currentAppId ?? runningAppId,
				settings: { ...settings },
				handledWindows: handled.size,
				clicks,
				lastPass,
				log: recent.slice(),
			};
		},
	};
}
