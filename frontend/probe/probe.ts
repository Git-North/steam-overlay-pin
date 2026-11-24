import { cap, errText, maskedOrigin, pad, sanitizeValue, slug, stripUrl, withTimeout } from './util';
import type { Timers } from './util';
import { collectClassHits, scanSteamClient } from './steamclient-scan';
import { DEFAULT_PATTERN, SCANNER_SOURCE, scannerExpression } from './scanner-source';
import type { ScannerOptions, ScannerResult } from './scanner-source';
import { describePopupManager, enumeratePopups, listTargets, pickScanTargets, scanTarget, summarizeWindowContext } from './targets';
import type { Cdp, TargetInfo, TargetScan } from './targets';
import { describeStore, scanPopups } from './popup-scan';

/**
 * Everything the probe needs from the outside world, injected so the whole thing can be driven by mocks.
 * index.tsx wires the real Steam objects; the tests wire fakes.
 */
export interface ProbeEnv {
	steamClient: any;
	win: any;
	cdp?: Cdp;
	addWindowCreateHook?: (cb: (ctx: any) => void) => void;
	/** Millennium's readable-name -> hashed-class modules, if available */
	getClassModules?: () => Array<Record<string, string>> | undefined;
	/** Persist a report file via the Lua backend. Resolves to the path, or "ERROR: ..." */
	write: (name: string, content: string, append?: boolean) => Promise<string>;
	timers: Timers;
	now: () => number;
	console?: { log: (...a: any[]) => void; warn: (...a: any[]) => void };
}

export interface ProbeOptions {
	maxScans: number;
	maxTargetsPerScan: number;
	maxPopupsPerScan: number;
	cdpTimeoutMs: number;
	startupDelayMs: number;
	overlayOpenDelaysMs: number[];
	overlayCloseDelaysMs: number[];
	appStartDelaysMs: number[];
	appStopDelaysMs: number[];
	windowCreatedDelayMs: number;
	pattern: string;
	/** a report is shrunk if its JSON is bigger than this */
	maxReportBytes: number;
}

export const DEFAULT_OPTIONS: ProbeOptions = {
	maxScans: 60,
	maxTargetsPerScan: 10,
	maxPopupsPerScan: 12,
	cdpTimeoutMs: 4000,
	startupDelayMs: 2000,
	overlayOpenDelaysMs: [600, 2500],
	overlayCloseDelaysMs: [300, 1500],
	appStartDelaysMs: [10000, 30000],
	appStopDelaysMs: [1000],
	windowCreatedDelayMs: 600,
	pattern: DEFAULT_PATTERN,
	maxReportBytes: 1_800_000,
};

export interface ProbeStatus {
	started: boolean;
	stopped: boolean;
	scansRequested: number;
	scansWritten: number;
	lastFile?: string;
	problems: string[];
}

export interface Probe {
	start(): Promise<void>;
	stop(): void;
	/** Run a scan now (used from devtools as window.__overlayProbe.scan("label")). Resolves to the file path. */
	scan(label: string): Promise<string | undefined>;
	status(): ProbeStatus;
}

interface Unregisterable {
	unregister?: () => void;
}

/** Which dialog an overlay request is for. A web page request carries the page URL: only a masked origin is kept. */
function describeDialog(req: any): string {
	const raw = String(req?.strDialog ?? '');
	if (req?.bWebPage) return maskedOrigin(stripUrl(raw).origin);
	return /^[a-z_]{1,30}$/.test(raw) ? raw : `[text:${raw.length}]`;
}

function fmtDelay(ms: number): string {
	return ms < 1000 ? `${ms}ms` : `${ms / 1000}s`;
}

export function createProbe(env: ProbeEnv, overrides: Partial<ProbeOptions> = {}): Probe {
	const opts: ProbeOptions = { ...DEFAULT_OPTIONS, ...overrides };
	const log = env.console ?? { log: () => undefined, warn: () => undefined };

	let started = false;
	let stopped = false;
	let seq = 0;
	let requested = 0;
	let written = 0;
	let lastFile: string | undefined;
	let chain: Promise<unknown> = Promise.resolve();
	let createdTimer: unknown;
	let tokens: Record<string, string> = {};
	const problems: string[] = [];
	const recent: Array<Record<string, unknown>> = [];
	const registrations: Unregisterable[] = [];
	const pendingTimers = new Set<unknown>();

	const iso = () => new Date(env.now()).toISOString();

	function problem(message: string): void {
		if (problems.length < 50) problems.push(message);
		log.warn('[overlay-probe]', message);
	}

	/** Never throws. Returns the written path, or undefined if the backend refused. */
	async function safeWrite(name: string, content: string, append = false): Promise<string | undefined> {
		try {
			const result = await env.write(name, content, append);
			if (typeof result === 'string' && result.startsWith('ERROR:')) {
				problem(`write ${name}: ${result}`);
				return undefined;
			}
			return result;
		} catch (e) {
			problem(`write ${name}: ${errText(e)}`);
			return undefined;
		}
	}

	function event(kind: string, data: Record<string, unknown> = {}): void {
		// Millennium's window-create hook has no unregister handle, so a stopped probe can still be called back
		if (stopped) return;
		const entry = { t: iso(), kind, ...data };
		recent.push(entry);
		if (recent.length > 60) recent.shift();
		void safeWrite('events.ndjson', JSON.stringify(entry) + '\n', true);
	}

	async function attempt<T>(errors: string[], label: string, fn: () => Promise<T> | T): Promise<T | undefined> {
		try {
			return await fn();
		} catch (e) {
			errors.push(`${label}: ${errText(e)}`);
			return undefined;
		}
	}

	/* ---------------------------------------------------------------- static report */

	/** The scanner ships as a string; make sure the compiler left it valid JavaScript (and learn whether eval is allowed). */
	function checkScannerSource(): { ok: boolean; bytes: number; error?: string } {
		try {
			return { ok: typeof env.win.eval(SCANNER_SOURCE) === 'function', bytes: SCANNER_SOURCE.length };
		} catch (e) {
			return { ok: false, bytes: SCANNER_SOURCE.length, error: errText(e) };
		}
	}

	async function writeStatic(): Promise<void> {
		const errors: string[] = [];
		const steamClient = await attempt(errors, 'scanSteamClient', () => scanSteamClient(env.steamClient, env.win));
		const classHits = (await attempt(errors, 'class map', () => collectClassHits(env.getClassModules?.()))) ?? [];
		tokens = {};
		for (const hit of classHits) tokens[hit.token] = hit.name;
		const report = {
			schema: 1,
			kind: 'static',
			at: iso(),
			env: {
				userAgent: cap(env.win?.navigator?.userAgent, 200),
				hasSteamClient: !!env.steamClient,
				hasCdp: !!env.cdp,
				hasWindowCreateHook: typeof env.addWindowCreateHook === 'function',
			},
			steamClient,
			popupManager: describePopupManager(env.win),
			overlayStore: await attempt(errors, 'overlayStore', () => describeStore(env.win?.overlayStore)),
			scanner: checkScannerSource(),
			classHits,
			errors,
		};
		const path = await safeWrite('00-static.json', JSON.stringify(report, null, 1));
		if (path) log.log('[overlay-probe] wrote', path);
	}

	/* ---------------------------------------------------------------- scans */

	function scannerOptions(extra: Partial<ScannerOptions> = {}): ScannerOptions {
		return { pattern: opts.pattern, tokens, ...extra };
	}

	/** Scan Steam's main JS context: directly if eval works there, otherwise through CDP. */
	async function scanSharedContext(errors: string[], targets: TargetInfo[]): Promise<ScannerResult | undefined> {
		const options = scannerOptions({ elements: false });
		try {
			return env.win.eval(scannerExpression(options)) as ScannerResult;
		} catch (e) {
			errors.push(`sharedContext direct eval: ${errText(e)}`);
		}
		const shared = targets.find((t) => t.title === 'SharedJSContext');
		if (env.cdp && shared) {
			const viaCdp = await scanTarget(env.cdp, shared, options, opts.cdpTimeoutMs, env.timers);
			if (viaCdp.error) errors.push(`sharedContext via CDP: ${viaCdp.error}`);
			return viaCdp.result;
		}
		return undefined;
	}

	function shrink(report: any): void {
		if (JSON.stringify(report).length <= opts.maxReportBytes) return;
		for (const scan of [...(report.targetScans ?? []), ...(report.popupScans ?? [])]) {
			if (scan.result?.matches) scan.result.matches = scan.result.matches.slice(0, 20);
		}
		if (JSON.stringify(report).length > opts.maxReportBytes && report.overlayStore) report.overlayStore = { shrunk: true };
		report.shrunk = true;
	}

	async function doScan(label: string): Promise<string | undefined> {
		if (stopped) return undefined;
		const n = ++seq;
		const errors: string[] = [];
		const report: Record<string, unknown> = { schema: 1, kind: 'scan', seq: n, label, at: iso(), recentEvents: recent.slice(-25) };

		// the typings promise only ids and sizes, but the real object is not documented: keep numbers and ids, shrink any text
		report.overlayBrowserInfo = sanitizeValue(
			await attempt(errors, 'GetOverlayBrowserInfo', () =>
				withTimeout(Promise.resolve(env.steamClient.Overlay.GetOverlayBrowserInfo()), opts.cdpTimeoutMs, 'GetOverlayBrowserInfo', env.timers),
			),
		);

		let targets: TargetInfo[] = [];
		if (env.cdp) {
			targets = (await attempt(errors, 'Target.getTargets', () => listTargets(env.cdp as Cdp, opts.cdpTimeoutMs, env.timers))) ?? [];
		}
		report.cdp = { available: !!env.cdp, targetCount: targets.length, targets: targets.slice(0, 60) };
		report.popups = await attempt(errors, 'enumeratePopups', () => enumeratePopups(env.win));
		report.sharedContext = await scanSharedContext(errors, targets);

		const targetScans: TargetScan[] = [];
		if (env.cdp) {
			for (const target of pickScanTargets(targets, opts.maxTargetsPerScan)) {
				targetScans.push(await scanTarget(env.cdp, target, scannerOptions(), opts.cdpTimeoutMs, env.timers));
			}
		}
		report.targetScans = targetScans;
		report.popupScans = await attempt(errors, 'scanPopups', () => scanPopups(env.win, scannerOptions(), opts.maxPopupsPerScan));
		report.overlayStore = await attempt(errors, 'overlayStore', () => describeStore(env.win?.overlayStore));
		report.errors = errors;
		shrink(report);

		const path = await safeWrite(`scan-${pad(n)}-${slug(label)}.json`, JSON.stringify(report, null, 1));
		if (path) {
			written++;
			lastFile = path;
			log.log('[overlay-probe] wrote', path);
		}
		return path;
	}

	function enqueue(label: string): Promise<string | undefined> {
		const run = chain.then(() => doScan(label));
		chain = run.catch((e) => problem(`scan "${label}": ${errText(e)}`));
		return run.catch((): string | undefined => undefined);
	}

	function requestScan(label: string, delayMs: number): void {
		if (stopped || requested >= opts.maxScans) return;
		requested++;
		const handle = env.timers.setTimeout(() => {
			pendingTimers.delete(handle);
			void enqueue(label);
		}, delayMs);
		pendingTimers.add(handle);
	}

	function schedule(label: string, delays: number[]): void {
		for (const ms of delays) requestScan(`${label}+${fmtDelay(ms)}`, ms);
	}

	/* ---------------------------------------------------------------- hooks */

	function register(label: string, fn: () => Unregisterable | void): void {
		try {
			const handle = fn();
			if (handle) registrations.push(handle);
			event('registered', { api: label });
		} catch (e) {
			problem(`register ${label}: ${errText(e)}`);
			event('register-failed', { api: label, error: errText(e) });
		}
	}

	function onWindowCreated(ctx: unknown): void {
		try {
			event('window-created', summarizeWindowContext(ctx));
			if (stopped) return;
			if (createdTimer !== undefined) env.timers.clearTimeout(createdTimer);
			createdTimer = env.timers.setTimeout(() => {
				createdTimer = undefined;
				if (stopped || requested >= opts.maxScans) return;
				requested++;
				void enqueue('window-created');
			}, opts.windowCreatedDelayMs);
		} catch (e) {
			problem(`window-created handler: ${errText(e)}`);
		}
	}

	function installHooks(): void {
		const sc = env.steamClient;

		register('Overlay.RegisterForOverlayActivated', () =>
			sc.Overlay.RegisterForOverlayActivated((pid: number, appId: number, active: boolean, param3: boolean) => {
				try {
					event('overlay-activated', { pid, appId, active: !!active, param3 });
					if (active) schedule('overlay-open', opts.overlayOpenDelaysMs);
					else schedule('overlay-close', opts.overlayCloseDelaysMs);
				} catch (e) {
					problem(`overlay-activated handler: ${errText(e)}`);
				}
			}),
		);

		register('Overlay.RegisterForActivateOverlayRequests', () =>
			sc.Overlay.RegisterForActivateOverlayRequests((req: any) => {
				try {
					event('overlay-request', { appId: req?.appid, requestingApp: req?.unRequestingAppID, webPage: !!req?.bWebPage, dialog: describeDialog(req) });
				} catch (e) {
					problem(`overlay-request handler: ${errText(e)}`);
				}
			}),
		);

		register('GameSessions.RegisterForAppLifetimeNotifications', () =>
			sc.GameSessions.RegisterForAppLifetimeNotifications((n: any) => {
				try {
					event('app-lifetime', { appId: n?.unAppID, instance: n?.nInstanceID, running: !!n?.bRunning });
					if (n?.bRunning) schedule('app-start', opts.appStartDelaysMs);
					else schedule('app-stop', opts.appStopDelaysMs);
				} catch (e) {
					problem(`app-lifetime handler: ${errText(e)}`);
				}
			}),
		);

		if (typeof env.addWindowCreateHook === 'function') {
			register('Millennium.AddWindowCreateHook', () => {
				env.addWindowCreateHook?.(onWindowCreated);
			});
		}
	}

	/* ---------------------------------------------------------------- public API */

	return {
		async start() {
			if (started) return;
			started = true;
			event('probe-start', { options: { maxScans: opts.maxScans, pattern: opts.pattern } });
			await writeStatic();
			installHooks();
			requestScan('startup', opts.startupDelayMs);
		},

		stop() {
			stopped = true;
			for (const handle of pendingTimers) env.timers.clearTimeout(handle);
			pendingTimers.clear();
			if (createdTimer !== undefined) env.timers.clearTimeout(createdTimer);
			for (const reg of registrations.splice(0)) {
				try {
					reg.unregister?.();
				} catch {
					/* best effort */
				}
			}
		},

		scan(label: string) {
			if (stopped) return Promise.resolve(undefined);
			requested++;
			return enqueue(label);
		},

		status() {
			return { started, stopped, scansRequested: requested, scansWritten: written, lastFile, problems: problems.slice() };
		},
	};
}
