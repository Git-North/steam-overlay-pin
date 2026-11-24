/**
 * Scans the pages of Steam's own popup windows (the overlay, Notes, the overlay browser, ...) without CDP.
 *
 * Why: on the macOS client these windows show up in Target.getTargets with a blank "about://" URL, so the
 * CDP path never picks them. They are same-origin windows owned by SharedJSContext, though, and
 * g_PopupManager hands out their window objects. The scanner only uses window, document, location and
 * window.getComputedStyle, so it is compiled once in SharedJSContext (where eval is known to work) with
 * those names bound to the popup's own objects.
 *
 * Read-only, like the rest of the probe: it reads properties and runs the read-only DOM scanner.
 */

import { collectNames, errText, isSteamUiOrigin, sanitizeValue, stripUrl, titleLabel } from './util';
import { SCANNER_SOURCE } from './scanner-source';
import type { ScannerOptions, ScannerResult } from './scanner-source';

/** Keys on a popup object (or overlayStore) worth reporting with their (sanitized) value. */
export const STATE_KEY_RE = /pin|inplace|opacity|overlay|visible|hidden|focus|minimi|restore|dock/i;

/** "notes_230410_uid13272" -> "notes_#_uid#". Window names are internal ids; digits are the only variable part. */
export function nameShape(raw: unknown): string {
	const s = String(raw ?? '').replace(/\d+/g, '#');
	if (!s) return '';
	return /^[A-Za-z_#.\-]{1,80}$/.test(s) ? s : `[text:${s.length}]`;
}

export interface PopupScan {
	name: string;
	nameShape: string;
	/** pin/overlay/visibility-looking keys of the popup object and their sanitized values */
	state: Record<string, unknown>;
	result?: ScannerResult;
	skipped?: string;
	error?: string;
}

type BoundScanner = (opts: ScannerOptions) => ScannerResult;

function compileScanner(win: any): (w: any) => BoundScanner {
	const factory = win.eval(`(function (window, document, location) { return ${SCANNER_SOURCE}; })`);
	return (w: any) => factory(w, w.document, w.location);
}

function popupList(win: any): any[] {
	const pm = win?.g_PopupManager;
	if (!pm) return [];
	let value: any;
	try {
		value = typeof pm.GetPopups === 'function' ? pm.GetPopups() : pm.m_mapPopups;
	} catch {
		value = pm.m_mapPopups;
	}
	if (!value) return [];
	// Steam's GetPopups() returns an iterator (it has its own "next"), so take any iterable before falling back to
	// object values, which would list the iterator's methods instead of the popups.
	try {
		if (value instanceof Map) return Array.from(value.values());
		if (Array.isArray(value)) return value;
		if (typeof value[Symbol.iterator] === 'function') return Array.from(value);
	} catch {
		return [];
	}
	return typeof value === 'object' ? Object.values(value) : [];
}

function windowOf(popup: any): any {
	return popup?.window ?? popup?.m_popup ?? popup?.m_window ?? null;
}

/** Sanitized values of the state-looking keys of an object (own and inherited). Functions show as "[function]". */
export function stateOf(obj: any, re: RegExp = STATE_KEY_RE, max = 40): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of collectNames(obj, 400)) {
		if (!re.test(key) || Object.keys(out).length >= max) continue;
		try {
			out[key] = sanitizeValue(obj[key], 2);
		} catch {
			out[key] = '[unreadable]';
		}
	}
	return out;
}

export function scanPopups(win: any, options: ScannerOptions, max = 12): PopupScan[] {
	let bind: ((w: any) => BoundScanner) | undefined;
	let compileError: string | undefined;
	try {
		bind = compileScanner(win);
	} catch (e) {
		compileError = errText(e);
	}

	const out: PopupScan[] = [];
	for (const popup of popupList(win)) {
		if (out.length >= max) break;
		const rawName = popup?.m_strName ?? popup?.name ?? '';
		const entry: PopupScan = { name: titleLabel(rawName), nameShape: nameShape(rawName), state: {} };
		try {
			entry.state = stateOf(popup);
		} catch (e) {
			entry.state = { error: errText(e) };
		}
		if (/^contextmenu_/.test(String(rawName))) {
			entry.skipped = 'context menu';
			out.push(entry);
			continue;
		}
		const w = windowOf(popup);
		let origin = '';
		try {
			origin = stripUrl(String(w?.location?.href ?? '')).origin;
		} catch {
			/* cross-origin */
		}
		if (!w || !isSteamUiOrigin(origin)) {
			entry.skipped = w ? 'not a Steam UI page' : 'no window';
		} else if (!bind) {
			entry.error = `compile: ${compileError}`;
		} else {
			try {
				// JSON round trip: plain data only, nothing that keeps the popup's objects alive
				entry.result = JSON.parse(JSON.stringify(bind(w)(options)));
			} catch (e) {
				entry.error = errText(e);
			}
		}
		out.push(entry);
	}
	return out;
}

/** Shape of a store object such as window.overlayStore: member names, state-looking values, Map sizes. */
export function describeStore(obj: any): Record<string, unknown> {
	if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return { present: false };
	const maps: Record<string, unknown> = {};
	for (const key of collectNames(obj, 400)) {
		try {
			const v = obj[key];
			if (v instanceof Map || (v && typeof v.size === 'number' && typeof v.keys === 'function')) {
				maps[key] = { size: v.size, keys: Array.from(v.keys()).slice(0, 10).map((k: unknown) => sanitizeValue(k)) };
			}
		} catch {
			/* getter threw: skip */
		}
	}
	let ctor = '';
	try {
		ctor = titleLabel(obj.constructor?.name);
	} catch {
		/* ignore */
	}
	return {
		present: true,
		ctor,
		names: collectNames(obj, 300),
		state: stateOf(obj, STATE_KEY_RE, 80),
		values: sanitizeValue(obj, 2),
		maps,
	};
}
