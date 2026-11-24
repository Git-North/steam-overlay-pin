import { cap, collectNames, errText, isSteamUiOrigin, maskedOrigin, stripUrl, titleLabel, withTimeout } from './util';
import type { Timers } from './util';
import { scannerExpression } from './scanner-source';
import type { ScannerOptions, ScannerResult } from './scanner-source';

/** What Millennium's ChromeDevToolsProtocol object looks like to us. */
export interface Cdp {
	send(method: string, params?: any, sessionId?: string): Promise<any>;
}

export type TargetKind = 'steam-ui' | 'blank' | 'external' | 'other';

export interface TargetInfo {
	targetId: string;
	type: string;
	kind: TargetKind;
	/** steam-ui and blank: the title if it is a window name or plain UI words, else "[text:N]". external: "[external]". */
	title: string;
	/** steam-ui: origin + path. external: "https://[host]" (Valve-owned hosts keep their origin). Query strings and fragments are always dropped. */
	url: string;
	attached: boolean;
	/** Steam's shared JS context (where Millennium lives); never scanned */
	sharedContext: boolean;
	/** the title or path suggests overlay UI; scanned first */
	overlayLike: boolean;
}

const OVERLAY_PRIORITY_RE = /overlay|browser|notes|guide|achiev|chat|friends|pinned/i;

/**
 * Privacy: Steam's own UI pages keep their titles only if they look like window names or UI words; anything
 * else (pages the user browses inside the overlay browser) is reduced to "[external]" and a masked host, so a
 * shared report never contains browsing history. The flags are decided on the real title, before masking.
 */
export function classifyTarget(raw: any): TargetInfo {
	const url = typeof raw?.url === 'string' ? raw.url : '';
	const rawTitle = typeof raw?.title === 'string' ? raw.title : '';
	const { origin, path } = stripUrl(url);
	let kind: TargetKind;
	let title: string;
	let shownUrl: string;
	if (url === 'about:blank' || url === '') {
		kind = 'blank';
		title = titleLabel(rawTitle);
		shownUrl = url;
	} else if (isSteamUiOrigin(origin)) {
		kind = 'steam-ui';
		title = titleLabel(rawTitle);
		shownUrl = origin + path;
	} else if (/^https?:\/\//.test(origin)) {
		kind = 'external';
		title = '[external]';
		shownUrl = maskedOrigin(origin);
	} else {
		kind = 'other';
		title = '[other]';
		shownUrl = origin || cap(url.split(':')[0] + ':', 20);
	}
	return {
		targetId: cap(raw?.targetId, 80),
		type: cap(raw?.type, 20),
		kind,
		title,
		url: shownUrl,
		attached: !!raw?.attached,
		sharedContext: kind === 'steam-ui' && rawTitle === 'SharedJSContext',
		overlayLike: kind === 'steam-ui' && OVERLAY_PRIORITY_RE.test(`${rawTitle} ${path}`),
	};
}

export async function listTargets(cdp: Cdp, timeoutMs: number, timers: Timers): Promise<TargetInfo[]> {
	const res = await withTimeout(cdp.send('Target.getTargets', {}), timeoutMs, 'Target.getTargets', timers);
	const infos: any[] = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
	return infos.map(classifyTarget);
}

/** Which targets are worth a DOM scan, overlay-looking ones first, capped. */
export function pickScanTargets(targets: TargetInfo[], max: number): TargetInfo[] {
	const candidates = targets.filter((t) => t.kind === 'steam-ui' && t.type === 'page' && !t.sharedContext);
	candidates.sort((a, b) => Number(b.overlayLike) - Number(a.overlayLike));
	return candidates.slice(0, max);
}

export interface TargetScan {
	target: Pick<TargetInfo, 'targetId' | 'type' | 'title' | 'url'>;
	result?: ScannerResult;
	error?: string;
}

/** Attach, run the read-only scanner, detach. Never throws; failures land in `error`. */
export async function scanTarget(cdp: Cdp, target: TargetInfo, opts: ScannerOptions, timeoutMs: number, timers: Timers): Promise<TargetScan> {
	const header = { targetId: target.targetId, type: target.type, title: target.title, url: target.url };
	let sessionId: string | undefined;
	try {
		const attached = await withTimeout(cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }), timeoutMs, 'attachToTarget', timers);
		sessionId = attached?.sessionId;
		if (!sessionId) throw new Error('attachToTarget returned no sessionId');
		const evaluated = await withTimeout(
			cdp.send('Runtime.evaluate', { expression: scannerExpression(opts), returnByValue: true, awaitPromise: false }, sessionId),
			timeoutMs,
			'Runtime.evaluate',
			timers,
		);
		if (evaluated?.exceptionDetails) {
			throw new Error(cap(evaluated.exceptionDetails.text ?? 'evaluate threw', 200));
		}
		return { target: header, result: evaluated?.result?.value as ScannerResult };
	} catch (e) {
		return { target: header, error: errText(e) };
	} finally {
		if (sessionId) {
			try {
				await withTimeout(cdp.send('Target.detachFromTarget', { sessionId }), timeoutMs, 'detachFromTarget', timers);
			} catch {
				/* best effort */
			}
		}
	}
}

/* ---------- popups known to Steam's own popup manager (no CDP needed) ---------- */

export interface PopupSummary {
	name: string;
	title: string;
	url: string;
	source: string;
}

export function describePopupManager(win: any): { present: boolean; names: string[] } {
	const pm = win?.g_PopupManager;
	return pm ? { present: true, names: collectNames(pm, 80) } : { present: false, names: [] };
}

/** Best-effort enumeration; the shape of g_PopupManager is not documented, so try the likely accessors. */
export function enumeratePopups(win: any, max = 30): PopupSummary[] {
	const pm = win?.g_PopupManager;
	if (!pm) return [];
	const found: Array<{ popup: any; source: string }> = [];
	const take = (value: any, source: string) => {
		try {
			if (!value) return;
			const list: any[] =
				value instanceof Map
					? Array.from(value.values())
					: Array.isArray(value)
						? value
						: typeof value[Symbol.iterator] === 'function'
							? Array.from(value)
							: typeof value === 'object'
								? Object.values(value)
								: [];
			for (const popup of list) found.push({ popup, source });
		} catch {
			/* ignore */
		}
	};
	try {
		if (typeof pm.GetPopups === 'function') take(pm.GetPopups(), 'GetPopups()');
	} catch {
		/* ignore */
	}
	for (const prop of ['m_mapPopups', 'm_rgPopups', 'm_popups', 'm_mapWindows']) {
		if (found.length === 0) take(pm[prop], prop);
	}

	const out: PopupSummary[] = [];
	for (const { popup, source } of found.slice(0, max)) {
		try {
			const w = popup?.window ?? popup?.m_popup ?? popup?.m_window ?? null;
			let href = '';
			let title = '';
			try {
				href = String(w?.location?.href ?? '');
				title = String(w?.document?.title ?? '');
			} catch {
				/* cross-origin window: leave empty */
			}
			const { origin, path } = stripUrl(href);
			const steamUi = isSteamUiOrigin(origin);
			out.push({
				name: titleLabel(popup?.m_strName ?? popup?.name),
				title: steamUi ? titleLabel(title) : '[external]',
				url: steamUi ? origin + path : maskedOrigin(origin),
				source,
			});
		} catch {
			/* skip unreadable popup */
		}
	}
	return out;
}

/** Shape of the object handed to a window-create hook: key names only, plus a name if there is one. */
export function summarizeWindowContext(ctx: any): { name: string; keys: string[]; hasWindow: boolean } {
	return {
		name: titleLabel(ctx?.m_strName ?? ctx?.name),
		keys: collectNames(ctx, 40),
		hasWindow: !!(ctx?.window ?? ctx?.m_popup ?? ctx?.m_window),
	};
}
