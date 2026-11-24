import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createProbe } from '../frontend/probe/probe';
import type { ProbeEnv, ProbeOptions } from '../frontend/probe/probe';
import { makeFakeCdp, makeOverlayWindow, makeTimers } from './helpers';

const SHARED = { targetId: 'T-shared', type: 'page', title: 'SharedJSContext', url: 'https://steamloopback.host/index.html?IN_STEAMUI_SHARED_CONTEXT=1' };
const OVERLAY = { targetId: 'T-overlay', type: 'page', title: 'OverlayBrowser_Browser', url: 'https://steamloopback.host/routes/overlay?appid=480#x' };
const EXTERNAL = { targetId: 'T-ext', type: 'page', title: 'Secret Bank Login', url: 'https://bank.example/login/session-42?token=abc' };

/** A complete fake Steam: SteamClient with capturing registrations, a CDP backed by jsdom pages, a file-collecting backend. */
function makeWorld(overrides: Partial<ProbeEnv> = {}, optionOverrides: Partial<ProbeOptions> = {}) {
	const timers = makeTimers();
	const callbacks: Record<string, (...args: any[]) => void> = {};
	const unregistered: string[] = [];
	const reg = (name: string) => (cb: (...args: any[]) => void) => {
		callbacks[name] = cb;
		return { unregister: () => unregistered.push(name) };
	};

	const sharedDom = new JSDOM('<body></body>', { url: SHARED.url, runScripts: 'outside-only' });
	sharedDom.window.localStorage.setItem('overlay_pinned_windows', JSON.stringify({ notes: { pinned: true } }));
	const overlayDom = makeOverlayWindow(OVERLAY.url);
	const externalDom = new JSDOM('<body><div aria-label="Pin this"></div><p>secret page text</p></body>', { url: EXTERNAL.url, runScripts: 'outside-only' });

	const cdp = makeFakeCdp([SHARED, OVERLAY, EXTERNAL], { 'T-shared': sharedDom, 'T-overlay': overlayDom, 'T-ext': externalDom });

	const steamClient: any = {
		Overlay: {
			RegisterForOverlayActivated: reg('overlay'),
			RegisterForActivateOverlayRequests: reg('request'),
			GetOverlayBrowserInfo: async () => [{ appID: 480, nBrowserID: 7, gameID: '480', unPID: 1234 }],
			PinWindow() {},
		},
		GameSessions: { RegisterForAppLifetimeNotifications: reg('lifetime') },
	};

	const files = new Map<string, string>();
	const writes: Array<{ name: string; append: boolean }> = [];
	const hooks: Array<(ctx: any) => void> = [];

	const win: any = {
		navigator: { userAgent: 'test-agent' },
		g_PopupManager: {},
		eval: (code: string) => (sharedDom.window as any).eval(code),
	};

	const env: ProbeEnv = {
		steamClient,
		win,
		cdp,
		addWindowCreateHook: (cb) => hooks.push(cb),
		getClassModules: () => [{ OverlayPinnedView: 'hx9a', Unrelated: 'zz' }],
		write: async (name, content, append) => {
			writes.push({ name, append: !!append });
			files.set(name, append ? (files.get(name) ?? '') + content : content);
			return `/reports/${name}`;
		},
		timers,
		now: () => 1_700_000_000_000 + timers.clock(),
		console: { log: () => undefined, warn: () => undefined },
		...overrides,
	};
	const probe = createProbe(env, optionOverrides);
	const json = (name: string) => JSON.parse(files.get(name) ?? 'null');
	const scanFiles = () => [...files.keys()].filter((k) => k.startsWith('scan-')).sort();
	return { probe, env, timers, callbacks, unregistered, files, writes, hooks, cdp, steamClient, win, json, scanFiles, overlayDom };
}

test('start writes the static report: runtime API names, pin candidates, class hashes', async () => {
	const w = makeWorld();
	await w.probe.start();

	const report = w.json('00-static.json');
	assert.equal(report.kind, 'static');
	assert.equal(report.env.hasCdp, true);
	assert.equal(report.env.hasWindowCreateHook, true);
	assert.ok(report.steamClient.pinLike.includes('Overlay.PinWindow'));
	assert.deepEqual(report.classHits, [{ name: 'OverlayPinnedView', token: 'hx9a' }]);
	assert.equal(report.scanner.ok, true, 'the scanner string is valid JavaScript after bundling');
	assert.equal(report.popupManager.present, true);
	assert.equal(w.timers.pending(), 1, 'one startup scan scheduled');
});

test('start registers the overlay, request and lifetime hooks plus the window-create hook', async () => {
	const w = makeWorld();
	await w.probe.start();
	assert.deepEqual(Object.keys(w.callbacks).sort(), ['lifetime', 'overlay', 'request']);
	assert.equal(w.hooks.length, 1);
	const events = (w.files.get('events.ndjson') ?? '').trim().split('\n').map((l) => JSON.parse(l));
	assert.deepEqual(events.filter((e) => e.kind === 'registered').map((e) => e.api).sort(), [
		'GameSessions.RegisterForAppLifetimeNotifications',
		'Millennium.AddWindowCreateHook',
		'Overlay.RegisterForActivateOverlayRequests',
		'Overlay.RegisterForOverlayActivated',
	]);
});

test('startup scan: records overlay info, redacted targets, shared-context storage, and the pin button in the overlay page', async () => {
	const w = makeWorld();
	await w.probe.start();
	await w.timers.advance(2000);

	assert.deepEqual(w.scanFiles(), ['scan-0001-startup.json']);
	const scan = w.json('scan-0001-startup.json');
	assert.equal(scan.label, 'startup');
	assert.deepEqual(scan.overlayBrowserInfo, [{ appID: 480, nBrowserID: 7, gameID: '480', unPID: 1234 }]);
	assert.equal(scan.cdp.targetCount, 3);

	const ext = scan.cdp.targets.find((t: any) => t.targetId === 'T-ext');
	assert.deepEqual([ext.title, ext.url], ['[external]', 'https://[host]']);

	// the shared context was scanned directly: storage keys only, no element walk
	assert.deepEqual(scan.sharedContext.storage.map((s: any) => s.key), ['overlay_pinned_windows']);
	assert.equal(scan.sharedContext.matches.length, 0);

	// only the Steam-UI overlay page was scanned via CDP (not shared context, not the external page)
	assert.deepEqual(scan.targetScans.map((s: any) => s.target.targetId), ['T-overlay']);
	const match = scan.targetScans[0].result.matches.find((m: any) => m.aria === 'Pin window');
	assert.deepEqual([match.handlers, match.owners], [['onClick'], ['PinButton', 'OverlayWindowChrome']]);
	assert.deepEqual(scan.targetScans[0].result.classTokens, [['hx9a', 'OverlayPinnedView']]);
});

test('reports never contain browsing data or page text', async () => {
	const w = makeWorld();
	// text a user typed, sitting in elements that the scanner matches, and in a Steam UI title attribute
	w.overlayDom.window.document.body.insertAdjacentHTML(
		'beforeend',
		'<div class="notes-body">dear diary my bank pin is 4821</div><a class="pin-tab" title="Weekend plans" aria-label="Pin: Weekend plans">Weekend plans</a>',
	);
	await w.probe.start();
	await w.timers.advance(2000);
	w.callbacks.overlay(1, 480, true, false);
	await w.timers.advance(3000);

	const all = [...w.files.values()].join('\n');
	const leaks = ['Secret Bank Login', 'session-42', 'token=abc', 'bank.example', 'secret page text', 'secret note text', 'dear diary', '4821', 'Weekend', 'appid=480', 'IN_STEAMUI_SHARED_CONTEXT'];
	for (const leak of leaks) {
		assert.ok(!all.includes(leak), `leaked: ${leak}`);
	}
	assert.ok(all.includes('notes-body'), 'the element itself is still reported, by class name');
});

test('overlayBrowserInfo is sanitised: unknown string fields never reach the report', async () => {
	const w = makeWorld();
	w.steamClient.Overlay.GetOverlayBrowserInfo = async () => [
		{ appID: 480, nBrowserID: 7, gameID: '480', unPID: 1234, strURL: 'https://bank.example/login?token=abc', strTitle: 'Secret Bank Login', extra: { note: 'dear diary' } },
	];
	await w.probe.start();
	await w.timers.advance(2000);
	const scan = w.json('scan-0001-startup.json');
	assert.deepEqual(scan.overlayBrowserInfo, [
		{ appID: 480, nBrowserID: 7, gameID: '480', unPID: 1234, strURL: '[text:36]', strTitle: '[text:17]', extra: { note: '[text:10]' } },
	]);
	assert.ok(!JSON.stringify(scan).match(/bank|diary|token/));
});

test('overlay open then close schedules the documented scans, in order, and records events', async () => {
	const w = makeWorld();
	await w.probe.start();
	await w.timers.advance(2000); // startup scan
	w.callbacks.overlay(555, 480, true, false);
	await w.timers.advance(2500);
	w.callbacks.overlay(555, 480, false, false);
	await w.timers.advance(1500);

	assert.deepEqual(w.scanFiles(), [
		'scan-0001-startup.json',
		'scan-0002-overlay-open-600ms.json',
		'scan-0003-overlay-open-2-5s.json',
		'scan-0004-overlay-close-300ms.json',
		'scan-0005-overlay-close-1-5s.json',
	]);
	const last = w.json('scan-0005-overlay-close-1-5s.json');
	const kinds = last.recentEvents.map((e: any) => e.kind);
	assert.ok(kinds.includes('overlay-activated'));
	const activations = last.recentEvents.filter((e: any) => e.kind === 'overlay-activated');
	assert.deepEqual(activations.map((e: any) => e.active), [true, false]);
});

test('app lifetime events schedule scans', async () => {
	const w = makeWorld();
	await w.probe.start();
	await w.timers.advance(2000);
	w.callbacks.lifetime({ unAppID: 480, nInstanceID: 1, bRunning: true });
	await w.timers.advance(30000);
	w.callbacks.lifetime({ unAppID: 480, nInstanceID: 1, bRunning: false });
	await w.timers.advance(1000);
	assert.deepEqual(w.scanFiles().map((f) => f.replace(/^scan-\d+-/, '')), ['startup.json', 'app-start-10s.json', 'app-start-30s.json', 'app-stop-1s.json']);
});

test('overlay requests never record the page a game asked for, only which kind of dialog', async () => {
	const w = makeWorld();
	await w.probe.start();
	w.callbacks.request({ appid: 480, bWebPage: true, strDialog: 'https://example.com/private/path?q=secret', unRequestingAppID: 480 });
	w.callbacks.request({ appid: 480, bWebPage: true, strDialog: 'https://store.steampowered.com/app/480?q=secret', unRequestingAppID: 480 });
	w.callbacks.request({ appid: 480, bWebPage: false, strDialog: 'achievements', unRequestingAppID: 480 });
	w.callbacks.request({ appid: 480, bWebPage: false, strDialog: 'chat?steamid=7656119', unRequestingAppID: 480 });
	await w.timers.flush();
	const events = (w.files.get('events.ndjson') ?? '').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.kind === 'overlay-request');
	assert.equal(events.length, 4);
	assert.deepEqual(events.slice(0, 3).map((e) => e.dialog), ['https://[host]', 'https://store.steampowered.com', 'achievements']);
	assert.match(events[3].dialog, /^\[text:\d+\]$/, 'a dialog string that is not a plain dialog name is reduced to its length');
	assert.ok(!(w.files.get('events.ndjson') ?? '').match(/secret|example\.com|7656119/));
});

test('window-created events are debounced into one scan', async () => {
	const w = makeWorld();
	await w.probe.start();
	await w.timers.advance(2000);
	for (let i = 0; i < 5; i++) {
		w.hooks[0]({ m_strName: `popup-${i}`, window: {} });
		await w.timers.advance(100);
	}
	await w.timers.advance(600);
	assert.deepEqual(w.scanFiles().map((f) => f.replace(/^scan-\d+-/, '')), ['startup.json', 'window-created.json']);
	const events = (w.files.get('events.ndjson') ?? '').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(events.filter((e) => e.kind === 'window-created').length, 5, 'every window is still logged');
});

test('a window-create hook cannot be unregistered, so after stop() it must stay silent', async () => {
	const w = makeWorld();
	await w.probe.start();
	await w.timers.flush();
	w.probe.stop();
	const before = w.files.get('events.ndjson');

	w.hooks[0]({ m_strName: 'late_popup', window: {} });
	await w.timers.flush();

	assert.equal(w.files.get('events.ndjson'), before, 'no event written after stop');
	assert.equal(w.timers.pending(), 0, 'no scan scheduled after stop');
});

test('maxScans caps how many scans are scheduled', async () => {
	const w = makeWorld({}, { maxScans: 3 });
	await w.probe.start();
	await w.timers.advance(2000);
	for (let i = 0; i < 5; i++) {
		w.callbacks.overlay(1, 480, true, false);
		w.callbacks.overlay(1, 480, false, false);
	}
	await w.timers.advance(10_000);
	assert.equal(w.scanFiles().length, 3);
	assert.equal(w.probe.status().scansWritten, 3);
});

test('one failing API does not stop the rest: scan records errors and carries on', async () => {
	const w = makeWorld();
	w.steamClient.Overlay.GetOverlayBrowserInfo = async () => {
		throw new Error('overlay gone');
	};
	w.cdp.failOn.add('Target.getTargets');
	await w.probe.start();
	await w.timers.advance(2000);

	const scan = w.json('scan-0001-startup.json');
	assert.ok(scan.errors.some((e: string) => e.startsWith('GetOverlayBrowserInfo:') && e.includes('overlay gone')));
	assert.ok(scan.errors.some((e: string) => e.startsWith('Target.getTargets:')));
	assert.equal(scan.cdp.targetCount, 0);
	assert.ok(scan.sharedContext, 'shared context scan still ran');
	assert.deepEqual(scan.targetScans, []);
});

test('a hook that cannot register is logged and the others still register', async () => {
	const w = makeWorld();
	delete w.steamClient.Overlay.RegisterForOverlayActivated;
	await w.probe.start();
	assert.deepEqual(Object.keys(w.callbacks).sort(), ['lifetime', 'request']);
	const events = (w.files.get('events.ndjson') ?? '').trim().split('\n').map((l) => JSON.parse(l));
	assert.ok(events.some((e) => e.kind === 'register-failed' && e.api === 'Overlay.RegisterForOverlayActivated'));
	assert.ok(w.probe.status().problems.some((p) => p.includes('RegisterForOverlayActivated')));
});

test('a refusing backend never throws; problems are recorded and scans keep going', async () => {
	let n = 0;
	const w = makeWorld({
		write: async (name) => {
			n++;
			if (n === 1) return 'ERROR: disk full';
			if (n === 2) throw new Error('ipc down');
			return `/reports/${name}`;
		},
	});
	await assert.doesNotReject(() => w.probe.start());
	await w.timers.advance(2000);
	const status = w.probe.status();
	assert.ok(status.problems.some((p) => p.includes('ERROR: disk full')));
	assert.ok(status.problems.some((p) => p.includes('ipc down')));
	assert.ok(status.scansWritten >= 1);
});

test('shared-context scan falls back to CDP when eval is not allowed in the page', async () => {
	const w = makeWorld();
	w.win.eval = () => {
		throw new EvalError('blocked by CSP');
	};
	await w.probe.start();
	await w.timers.advance(2000);
	const scan = w.json('scan-0001-startup.json');
	assert.ok(scan.errors.some((e: string) => e.includes('direct eval') && e.includes('blocked by CSP')));
	assert.deepEqual(scan.sharedContext.storage.map((s: any) => s.key), ['overlay_pinned_windows'], 'got the result through CDP instead');
});

test('the static report says so when eval is blocked, instead of failing', async () => {
	const w = makeWorld();
	w.win.eval = () => {
		throw new EvalError('blocked by CSP');
	};
	await w.probe.start();
	const report = w.json('00-static.json');
	assert.equal(report.scanner.ok, false);
	assert.match(report.scanner.error, /blocked by CSP/);
});

test('without CDP the probe still produces scans (popups and shared context only)', async () => {
	const w = makeWorld({ cdp: undefined });
	await w.probe.start();
	await w.timers.advance(2000);
	const scan = w.json('scan-0001-startup.json');
	assert.equal(scan.cdp.available, false);
	assert.deepEqual(scan.targetScans, []);
	assert.ok(scan.sharedContext);
});

test('a manual scan works and stop() cancels timers and unregisters every hook', async () => {
	const w = makeWorld();
	await w.probe.start();
	const path = await w.probe.scan('manual check');
	assert.equal(path, '/reports/scan-0001-manual-check.json');

	w.probe.stop();
	assert.deepEqual(w.unregistered.sort(), ['lifetime', 'overlay', 'request']);
	assert.equal(w.timers.pending(), 0, 'startup scan timer cleared');
	w.callbacks.overlay(1, 480, true, false); // a late callback must not schedule anything
	assert.equal(w.timers.pending(), 0);
	assert.equal(await w.probe.scan('after stop'), undefined);
});

test('oversized reports are shrunk below the backend limit', async () => {
	const w = makeWorld({}, { maxReportBytes: 500 });
	await w.probe.start();
	await w.timers.advance(2000);
	const scan = w.json('scan-0001-startup.json');
	assert.equal(scan.shrunk, true);
	assert.ok(scan.targetScans[0].result.matches.length <= 20);
});
