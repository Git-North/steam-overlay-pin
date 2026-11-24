import { cap, collectNames, errText, words } from './util';

/**
 * Static scan: which functions does the running Steam client really expose?
 * Names only, never values. The published typings are community-written, so this
 * runtime listing is the ground truth for "is there anything pin-related?".
 */

export interface SteamClientScan {
	moduleCount: number;
	nameCount: number;
	/** SteamClient module -> function/property names */
	modules: Record<string, string[]>;
	/** "Module.name" entries containing the word pin/pinned/unpin... */
	pinLike: string[];
	/** "Module.name" entries that look overlay / notes / popup related */
	overlayLike: string[];
	/** window globals worth knowing about (g_*, overlay/pin/popup/notes related) */
	windowGlobals: string[];
	errors: string[];
}

const PIN_WORDS = new Set(['pin', 'pins', 'pinned', 'unpin', 'unpinned', 'pinning', 'pinnable']);
const OVERLAY_HINTS = ['overlay', 'ingame', 'in_game', 'notes', 'opacity', 'popup', 'dock', 'floating'];

export function isPinLike(name: string): boolean {
	return words(name).some((w) => PIN_WORDS.has(w));
}

export function isOverlayLike(name: string): boolean {
	const lower = name.toLowerCase();
	return OVERLAY_HINTS.some((h) => lower.includes(h));
}

export function scanSteamClient(sc: any, win: any): SteamClientScan {
	const errors: string[] = [];
	const modules: Record<string, string[]> = {};
	let nameCount = 0;

	for (const mod of collectNames(sc)) {
		let value: any;
		try {
			value = sc[mod];
		} catch (e) {
			errors.push(`${mod}: ${errText(e)}`);
			continue;
		}
		const isObjectLike = value !== null && (typeof value === 'object' || typeof value === 'function');
		modules[mod] = isObjectLike ? collectNames(value) : [];
		nameCount += modules[mod].length;
	}

	const pinLike: string[] = [];
	const overlayLike: string[] = [];
	for (const [mod, names] of Object.entries(modules)) {
		const moduleIsOverlay = isOverlayLike(mod);
		if (isPinLike(mod)) pinLike.push(mod);
		for (const name of names) {
			const full = `${mod}.${name}`;
			if (isPinLike(name)) pinLike.push(full);
			if (moduleIsOverlay || isOverlayLike(name)) overlayLike.push(full);
		}
	}

	const windowGlobals: string[] = [];
	try {
		for (const k of Object.getOwnPropertyNames(win)) {
			if (k.startsWith('g_') || isPinLike(k) || isOverlayLike(k)) windowGlobals.push(cap(k, 80));
		}
	} catch (e) {
		errors.push(`window globals: ${errText(e)}`);
	}

	return {
		moduleCount: Object.keys(modules).length,
		nameCount,
		modules,
		pinLike: pinLike.slice(0, 300),
		overlayLike: overlayLike.slice(0, 300),
		windowGlobals: windowGlobals.sort().slice(0, 200),
		errors,
	};
}

/* ---------- CSS-module class names (Steam minifies the DOM class names) ---------- */

export interface ClassHit {
	name: string;
	token: string;
}

const CLASS_NAME_RE = /pin|overlay|inplace|notes/i;

/**
 * Steam's DOM class names are hashed; Millennium exposes the readable-name -> hashed-name
 * modules. Return the ones relevant to the overlay so the DOM scanner can match tokens exactly.
 */
export function collectClassHits(modules: Array<Record<string, string>> | undefined, max = 200): ClassHit[] {
	const hits: ClassHit[] = [];
	const seen = new Set<string>();
	if (!Array.isArray(modules)) return hits;
	for (const mod of modules) {
		if (!mod || typeof mod !== 'object') continue;
		for (const name of Object.keys(mod)) {
			const token = mod[name];
			if (typeof token !== 'string' || !CLASS_NAME_RE.test(name) || seen.has(token)) continue;
			seen.add(token);
			hits.push({ name: cap(name, 80), token: cap(token, 80) });
			if (hits.length >= max) return hits;
		}
	}
	return hits;
}
