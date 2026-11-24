/** Small helpers shared by the probe. No Millennium or Steam imports: everything here is unit-testable. */

export interface Timers {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export function cap(value: unknown, max = 160): string {
	const s = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
	return s.length > max ? s.slice(0, max) + '…' : s;
}

export function errText(e: unknown): string {
	if (e instanceof Error) return cap(`${e.name}: ${e.message}`, 300);
	if (typeof e === 'string') return cap(e, 300);
	try {
		return cap(JSON.stringify(e), 300);
	} catch {
		return '[unprintable error]';
	}
}

/* ---------------------------------------------------------------- privacy filters
 *
 * Reports are meant to be pasted into chats and issues, so they must never carry what the user typed or
 * browsed. Display strings (labels, titles, window names) are therefore recorded only when they are made up
 * entirely of ordinary UI words, or look like an identifier that Steam itself chose; anything else is reduced
 * to its length, e.g. "[text:13]". The page-side scanner embeds the same word list and rules (scanner-source.ts);
 * a test keeps the two in step.
 */

export const UI_WORDS: readonly string[] =
	'a about achievement achievements add address an and back bar bold browser button cancel chat clear close collapse color community controller copy delete dock docked done drag edit expand find font forward friends from full fullscreen game go guide guides handle help hide home icon in italic keep link list lock maximize menu minimize more move music new next note notes of off ok on opacity open options or overlay overlays page paste pin pinned pinning pins prev previous print redo refresh reload remove resize restore save screen screenshot screenshots search settings share show size steam tab tabs text the this title to toggle top transparency transparent undo undock unlock unpin unpinned unpinning url web window windows'.split(
		' ',
	);

const UI_WORD_SET = new Set(UI_WORDS);

function squash(value: unknown): string {
	return (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)).replace(/\s+/g, ' ').trim();
}

/** The string itself when it is just UI words ("Pin window", "Web Browser"); otherwise "[text:N]". Empty stays empty. */
export function uiLabel(value: unknown, max = 40): string {
	const s = squash(value);
	if (!s) return '';
	const shrunk = `[text:${s.length}]`;
	if (s.length > max || /[^A-Za-z .,:;!?'&+\/-]/.test(s)) return shrunk;
	const parts = s
		.replace(/([a-z])([A-Z])/g, '$1 $2')
		.toLowerCase()
		.split(/[^a-z]+/)
		.filter(Boolean);
	return parts.length > 0 && parts.every((p) => UI_WORD_SET.has(p)) ? s : shrunk;
}

function identifierLike(s: string): boolean {
	return /^[A-Za-z0-9_.:#-]{1,80}$/.test(s) && (/[_.:#0-9]/.test(s) || (s.match(/[A-Z]/g) ?? []).length >= 2);
}

/** For titles and window names: identifier-like names that Steam chose ("MainMenu_uid2") also pass. */
export function titleLabel(value: unknown, max = 80): string {
	const s = squash(value);
	if (!s) return '';
	return identifierLike(s) ? s : uiLabel(s, max);
}

const OPEN_HOST_RE = /(^|\.)(steampowered\.com|steamcommunity\.com|steamstatic\.com|valvesoftware\.com|steamloopback\.host)$/i;

/** Origin of a web page with the host hidden ("https://[host]"), unless it is a Valve-owned or local Steam host. Other schemes pass through. */
export function maskedOrigin(origin: string): string {
	const m = /^(https?):\/\/([^/:?#]*)(?::\d+)?$/i.exec(origin);
	if (!m) return origin;
	return OPEN_HOST_RE.test(m[2]) ? origin : `${m[1].toLowerCase()}://[host]`;
}

/** Steam's own UI pages are served from exactly this host; a look-alike such as "evilsteamloopback.host" is not one. */
export function isSteamUiOrigin(origin: string): boolean {
	return /^https?:\/\/steamloopback\.host(:\d+)?$/i.test(origin);
}

/** Keeps numbers, booleans and digit strings (ids); every other string becomes "[text:N]". Bounded depth and width. */
export function sanitizeValue(value: unknown, depth = 0): unknown {
	try {
		switch (typeof value) {
			case 'undefined':
				return undefined;
			case 'boolean':
				return value;
			case 'number':
				return Number.isFinite(value) ? value : String(value);
			case 'bigint':
				return String(value);
			case 'string':
				return /^\d{1,20}$/.test(value) ? value : `[text:${value.length}]`;
			case 'function':
				return '[function]';
			case 'symbol':
				return '[symbol]';
		}
		if (value === null) return null;
		if (depth >= 4) return Array.isArray(value) ? '[array]' : '[object]';
		if (Array.isArray(value)) return value.slice(0, 20).map((v) => sanitizeValue(v, depth + 1));
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(value as object).slice(0, 30)) {
			try {
				out[cap(k, 40)] = sanitizeValue((value as any)[k], depth + 1);
			} catch {
				out[cap(k, 40)] = '[unreadable]';
			}
		}
		return out;
	} catch {
		return '[unreadable]';
	}
}

/** "RegisterForOverlayActivated" -> ["register","for","overlay","activated"]; "g_PopupManager" -> ["g","popup","manager"] */
export function words(name: string): string[] {
	return name
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/[^A-Za-z0-9]+/g, ' ')
		.toLowerCase()
		.split(' ')
		.filter(Boolean);
}

export function slug(label: string, max = 40): string {
	return (
		label
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, max) || 'scan'
	);
}

export function pad(n: number, width = 4): string {
	return String(n).padStart(width, '0');
}

/** Own + inherited (up to a few prototype levels) property names, sorted. Never throws. */
export function collectNames(obj: unknown, max = 600): string[] {
	const out = new Set<string>();
	let cur: any = obj;
	let depth = 0;
	while (cur && cur !== Object.prototype && depth < 4) {
		try {
			for (const k of Object.getOwnPropertyNames(cur)) {
				if (k !== 'constructor' && !k.startsWith('__')) out.add(k);
			}
		} catch {
			/* exotic object (Proxy, revoked, ...): keep what we have */
		}
		try {
			cur = Object.getPrototypeOf(cur);
		} catch {
			break;
		}
		depth++;
	}
	return Array.from(out).sort().slice(0, max);
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string, timers: Timers): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const handle = timers.setTimeout(() => reject(new Error(`${label}: timed out after ${ms}ms`)), ms);
		promise.then(
			(v) => {
				timers.clearTimeout(handle);
				resolve(v);
			},
			(e) => {
				timers.clearTimeout(handle);
				reject(e);
			},
		);
	});
}

/** Reduce a URL to origin + path; drops query and fragment (they can carry ids or tokens). */
export function stripUrl(url: string): { origin: string; path: string } {
	try {
		const u = new URL(url);
		return { origin: u.origin === 'null' ? `${u.protocol}//${u.host}` : u.origin, path: u.pathname };
	} catch {
		return { origin: '', path: '' };
	}
}
