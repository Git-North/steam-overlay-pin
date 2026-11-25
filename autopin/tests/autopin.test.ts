import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
	DEFAULT_OPTIONS,
	FALLBACK_HASHES,
	createAutoPin,
	findPinButton,
	identifyWindow,
	parseSettings,
	popupList,
	resolveTokens,
} from '../frontend/autopin';
import type { AutoPinEnv } from '../frontend/autopin';
import { CLASS_MAP, TOKENS, makeConsole, makePopupWindow, makeShared, makeSteamClient, makeTimers } from './helpers';

const [FIRST, SECOND] = DEFAULT_OPTIONS.overlayOpenDelaysMs;

/** Notes + browser + an unrelated popup, an auto-pinner wired to fakes, and helpers to drive it. */
async function setup(opts: { classMap?: unknown; settings?: unknown; popups?: Map<string, any>; noCreateHook?: boolean } = {}) {
	const notes = makePopupWindow({ kind: 'notes' });
	const browser = makePopupWindow({ kind: 'browser' });
	const other = makePopupWindow({ kind: 'other' });
	const popups =
		opts.popups ??
		new Map<string, any>([
			['notes', { m_strName: 'notes_1_uid1', window: notes.window }],
			['browser', { m_strName: 'browser_uid2', window: browser.window }],
			['other', { m_strName: 'settings_uid3', window: other.window }],
		]);
	const win = makeShared(popups);
	const sc = makeSteamClient();
	const timers = makeTimers();
	const out = makeConsole();
	const createHooks: Array<(ctx: unknown) => void> = [];
	const env: AutoPinEnv = {
		steamClient: sc.steamClient,
		win,
		addWindowCreateHook: opts.noCreateHook ? undefined : (cb) => createHooks.push(cb),
		getClassModules: () => ('classMap' in opts ? opts.classMap : CLASS_MAP),
		loadSettings: 'settings' in opts ? async () => opts.settings : undefined,
		timers,
		console: out.console,
	};
	const autopin = createAutoPin(env);
	await autopin.start();
	return {
		autopin,
		notes,
		browser,
		other,
		popups,
		win,
		sc,
		timers,
		out,
		createHooks,
		/** open the overlay and let both passes run */
		async openOverlay(appId?: number) {
			sc.overlay(true, appId);
			await timers.advance(SECOND + DEFAULT_OPTIONS.verifyDelayMs + 10);
		},
		async closeOverlay() {
			sc.overlay(false);
			await timers.advance(10);
		},
	};
}

/* ---------------------------------------------------------------- class names */

test('resolveTokens takes Pinned from the module that defines PinWindowButton', () => {
	const t = resolveTokens(CLASS_MAP);
	assert.deepEqual(t.pinButton, [TOKENS.PinWindowButton]);
	assert.deepEqual(t.pinned, [TOKENS.Pinned], 'the decoy module with its own "Pinned" is ignored');
	assert.deepEqual(t.source, { pinButton: 'class-map', pinned: 'class-map' });
	assert.ok(t.browser.includes(TOKENS.PinnedViewURLBar) && t.browser.includes(TOKENS.OverlayBrowserContainer));
	assert.ok(t.notes.includes('GameNotes'));
});

test('resolveTokens falls back to the known hashes when the class map is missing or useless', () => {
	for (const map of [undefined, null, [], [{ Foo: 'x' }], 'junk', [null, 42]]) {
		const t = resolveTokens(map);
		assert.deepEqual(t.pinButton, [FALLBACK_HASHES.PinWindowButton]);
		assert.deepEqual(t.pinned, [FALLBACK_HASHES.Pinned]);
		assert.deepEqual(t.source, { pinButton: 'fallback', pinned: 'fallback' });
	}
	// a map that knows the button but not "Pinned": only Pinned falls back
	const partial = resolveTokens([{ PinWindowButton: 'newBtn' }]);
	assert.deepEqual(partial.pinButton, ['newBtn']);
	assert.deepEqual(partial.pinned, [FALLBACK_HASHES.Pinned]);
});

test('class map missing: the hashed fallback still finds and pins the button', async () => {
	const fallbackPopup = () =>
		makePopupWindow({ kind: 'notes', pinButtonClass: FALLBACK_HASHES.PinWindowButton, pinnedClass: FALLBACK_HASHES.Pinned });
	const notes = fallbackPopup();
	const s = await setup({ classMap: undefined, popups: new Map([['notes', { window: notes.window }]]) });
	await s.openOverlay();
	assert.equal(notes.reactClicks.length, 1);
	assert.equal(notes.isPinned(), true);
	assert.ok(s.out.lines.some((l) => l.includes('pin button: fallback, pinned: fallback')), 'the log says the fallback was used');

	// a class map that throws when read is treated as missing
	const notes2 = fallbackPopup();
	const sc = makeSteamClient();
	const timers = makeTimers();
	const throwing = createAutoPin({
		steamClient: sc.steamClient,
		win: makeShared(new Map([['notes', { window: notes2.window }]])),
		getClassModules: () => {
			throw new Error('class map exploded');
		},
		timers,
	});
	await throwing.start();
	sc.overlay(true);
	await timers.advance(SECOND + 1000);
	assert.equal(notes2.reactClicks.length, 1);
});

/* ---------------------------------------------------------------- popups */

test('popupList accepts the iterator GetPopups() returns, plus Map, array and generator', () => {
	const items = [{ a: 1 }, { b: 2 }];
	const m = new Map(items.map((v, i) => [String(i), v]));
	assert.deepEqual(popupList({ g_PopupManager: { GetPopups: () => m.values() } }), items);
	assert.deepEqual(popupList({ g_PopupManager: { GetPopups: () => m } }), items);
	assert.deepEqual(popupList({ g_PopupManager: { GetPopups: () => items } }), items);
	function* gen() {
		yield* items;
	}
	assert.deepEqual(popupList({ g_PopupManager: { GetPopups: gen } }), items);
	assert.deepEqual(popupList({ g_PopupManager: { m_mapPopups: m } }), items);
	// unreadable: null (not [], which would look like "every window was closed")
	assert.equal(popupList({}), null);
	assert.equal(popupList({ g_PopupManager: { GetPopups: () => { throw new Error('x'); } } }), null);
	assert.equal(popupList({ g_PopupManager: { GetPopups: () => ({ next: 1 }) } }), null);
});

test('pins both Notes and the browser through an iterator from GetPopups(), and leaves other popups alone', async () => {
	const s = await setup();
	await s.openOverlay();
	assert.equal(s.notes.reactClicks.length, 1, 'Notes clicked once');
	assert.equal(s.browser.reactClicks.length, 1, 'browser clicked once');
	assert.equal(s.other.reactClicks.length, 0, 'unrelated popup untouched');
	assert.equal(s.notes.isPinned(), true);
	assert.equal(s.browser.isPinned(), true);
	assert.ok(s.out.lines.some((l) => l.startsWith('[overlay-autopin] clicked "Pin window to game" on the Notes window')));
	assert.ok(s.out.lines.some((l) => l === '[overlay-autopin] web browser window is now pinned'));
	assert.ok(s.out.lines.every((l) => l.startsWith('[overlay-autopin]') || l.startsWith('WARN [overlay-autopin]')), 'every line is prefixed');
	assert.equal(s.autopin.status().clicks, 2);
});

test('identifies Notes vs browser by DOM, whatever the window is called', () => {
	const t = resolveTokens(CLASS_MAP);
	assert.equal(identifyWindow(makePopupWindow({ kind: 'notes' }).window.document, t), 'notes');
	assert.equal(identifyWindow(makePopupWindow({ kind: 'browser' }).window.document, t), 'browser');
	assert.equal(identifyWindow(makePopupWindow({ kind: 'browser', legacyBrowserMarkup: true }).window.document, t), 'browser', 'CSS-module URL bar');
	assert.equal(
		identifyWindow(makePopupWindow({ kind: 'browser', legacyBrowserMarkup: true, browserClass: 'unrelated' }).window.document, t),
		'browser',
		'OverlayBrowserContainer alone is enough',
	);
	assert.equal(identifyWindow(makePopupWindow({ kind: 'other' }).window.document, t), undefined);
	// readable names rendered unhashed also count
	const plain = new JSDOM('<div class="PinnedViewURLBar"></div>').window.document;
	assert.equal(identifyWindow(plain, resolveTokens(undefined)), 'browser');
	// real Steam, overlay open, browser not pinned: only the plain class on PopupFullWindow (no URL bar, no container)
	const real = new JSDOM('<div class="PopupFullWindow C9tvuqqEXGcrkcAtHrQ_R OverlayBrowser_Browser"></div>').window.document;
	assert.equal(identifyWindow(real, t), 'browser', 'OverlayBrowser_Browser alone is enough');
	assert.equal(identifyWindow(real, resolveTokens(undefined)), 'browser', 'even without a class map');
});

test('the click reaches a React-style delegated onClick (and nothing else is clicked)', async () => {
	const s = await setup();
	const closeClicks: number[] = [];
	s.notes.window.document.querySelector('.closeH4sh').addEventListener('click', () => closeClicks.push(1));
	const native: string[] = [];
	s.notes.window.document.getElementById('root').addEventListener('click', (e: any) => native.push(e.target.className), true);
	await s.openOverlay();
	assert.equal(s.notes.reactClicks.length, 1, 'delegated React handler ran');
	assert.equal(native.length, 1, 'exactly one click event');
	assert.match(native[0], new RegExp(TOKENS.PinWindowButton));
	assert.equal(closeClicks.length, 0, 'close button untouched');
});

test('settings: only the enabled windows are pinned', async () => {
	const s = await setup({ settings: '{"notes":true,"browser":false}' });
	assert.deepEqual(s.autopin.status().settings, { notes: true, browser: false });
	await s.openOverlay();
	assert.equal(s.notes.reactClicks.length, 1);
	assert.equal(s.browser.reactClicks.length, 0);

	const none = await setup({ settings: { notes: false, browser: false } });
	await none.openOverlay();
	assert.equal(none.notes.reactClicks.length + none.browser.reactClicks.length, 0);
	assert.ok(none.out.lines.some((l) => l.includes('auto-pins: nothing')));
});

test('settings: junk and backend failures fall back to both windows', async () => {
	assert.deepEqual(parseSettings(undefined), { notes: true, browser: true });
	assert.deepEqual(parseSettings('not json'), { notes: true, browser: true });
	assert.deepEqual(parseSettings({ notes: 'no', browser: 0, extra: false }), { notes: true, browser: true });
	assert.deepEqual(parseSettings('{"browser":false}'), { notes: true, browser: false });

	const sc = makeSteamClient();
	const timers = makeTimers();
	const out = makeConsole();
	const autopin = createAutoPin({
		steamClient: sc.steamClient,
		win: makeShared(new Map()),
		loadSettings: async () => {
			throw new Error('backend down');
		},
		timers,
		console: out.console,
	});
	await autopin.start();
	assert.deepEqual(autopin.status().settings, { notes: true, browser: true });
	assert.ok(out.lines.some((l) => l.startsWith('WARN') && l.includes('backend down')));
	assert.ok(sc.cbs.overlay, 'hooks still registered');

	// a backend that never answers: start() still finishes after the timeout
	const sc2 = makeSteamClient();
	const timers2 = makeTimers();
	const hanging = createAutoPin({ steamClient: sc2.steamClient, win: {}, loadSettings: () => new Promise(() => {}), timers: timers2 });
	const started = hanging.start();
	await timers2.advance(DEFAULT_OPTIONS.settingsTimeoutMs + 1);
	await started;
	assert.ok(sc2.cbs.overlay);
});

/* ---------------------------------------------------------------- when not to click */

test('already pinned: no click, and the window is left alone after a later unpin', async () => {
	const notes = makePopupWindow({ kind: 'notes', pinned: true });
	const s = await setup({ popups: new Map([['notes', { window: notes.window }]]) });
	await s.openOverlay();
	assert.equal(notes.reactClicks.length, 0);
	assert.ok(s.out.lines.some((l) => l.includes('already pinned; leaving it alone')));

	notes.userClick(); // user unpins
	assert.equal(notes.isPinned(), false);
	await s.closeOverlay();
	await s.openOverlay();
	assert.equal(notes.reactClicks.length, 1, 'only the user click');
	assert.equal(notes.isPinned(), false);
});

test('hidden button: no click; pinned once it becomes visible', async () => {
	const notes = makePopupWindow({ kind: 'notes', hidden: true });
	const s = await setup({ popups: new Map([['notes', { window: notes.window }]]) });
	s.sc.overlay(true);
	await s.timers.advance(FIRST + 10);
	assert.equal(notes.reactClicks.length, 0, 'display:none title bar: not clicked');
	assert.deepEqual(s.autopin.status().lastPass?.skipped, ['notes: pin button not visible']);

	notes.setHidden(false);
	await s.timers.advance(SECOND);
	assert.equal(notes.reactClicks.length, 1, 'the second pass clicks it');
});

test('zero-size or detached button: no click', async () => {
	const notes = makePopupWindow({ kind: 'notes' });
	notes.button.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
	const browser = makePopupWindow({ kind: 'browser' });
	(browser.window.document.querySelector('.title-bar-actions') as HTMLElement).style.visibility = 'hidden';
	const s = await setup({ popups: new Map([['n', { window: notes.window }], ['b', { window: browser.window }]]) });
	await s.openOverlay();
	assert.equal(notes.reactClicks.length + browser.reactClicks.length, 0);
});

test('nothing happens while the overlay is closed', async () => {
	const s = await setup();
	await s.timers.advance(10_000);
	assert.equal(s.autopin.run()?.skipped[0], 'overlay closed');
	s.createHooks[0]({ windowName: 'notes' }); // window created with the overlay closed
	await s.timers.advance(10_000);
	assert.equal(s.notes.reactClicks.length + s.browser.reactClicks.length, 0);

	// closing the overlay before the first pass cancels it
	s.sc.overlay(true);
	await s.timers.advance(FIRST - 100);
	await s.closeOverlay();
	await s.timers.advance(10_000);
	assert.equal(s.notes.reactClicks.length, 0);
	assert.equal(s.timers.pending(), 0);
});

test('user unpins: not re-pinned until the window is reopened or the game restarts', async () => {
	const s = await setup();
	await s.openOverlay();
	assert.equal(s.notes.isPinned(), true);

	s.notes.userClick(); // user unpins Notes
	assert.equal(s.notes.isPinned(), false);

	// overlay reopened, windows created, manual pass: still not re-pinned
	await s.closeOverlay();
	await s.openOverlay();
	s.createHooks[0]({});
	await s.timers.advance(5000);
	s.autopin.run();
	assert.equal(s.notes.isPinned(), false, 'user choice respected');
	assert.equal(s.notes.reactClicks.length, 2, 'our click + the user click only');

	// the user closes Notes and opens it again: a new window, pinned once
	const reopened = makePopupWindow({ kind: 'notes' });
	s.popups.delete('notes');
	await s.openOverlay(); // pass prunes the closed window
	s.popups.set('notes', { window: reopened.window });
	s.createHooks[0]({});
	await s.timers.advance(5000);
	assert.equal(reopened.reactClicks.length, 1);
	assert.equal(reopened.isPinned(), true);

	// unpinned again; the game restarts and the same window object survives: pinned again
	reopened.userClick();
	await s.closeOverlay();
	s.sc.lifetime(false);
	s.sc.lifetime(true);
	await s.openOverlay();
	assert.equal(reopened.isPinned(), true);
	assert.equal(reopened.reactClicks.length, 3);
});

test('a different game starting does not reset this game’s windows', async () => {
	const s = await setup();
	await s.openOverlay(111);
	s.notes.userClick();
	await s.closeOverlay();
	s.sc.lifetime(true, 222);
	await s.openOverlay(111);
	assert.equal(s.notes.isPinned(), false);
});

test('a click that does not pin is reported and never retried', async () => {
	const notes = makePopupWindow({ kind: 'notes', onClick: () => undefined });
	const s = await setup({ popups: new Map([['notes', { window: notes.window }]]) });
	await s.openOverlay();
	await s.closeOverlay();
	await s.openOverlay();
	assert.equal(notes.reactClicks.length, 1);
	assert.ok(s.out.lines.some((l) => l.startsWith('WARN') && l.includes('does not show as pinned')));
});

test('ambiguous pin buttons outside the title bar are not clicked', () => {
	const doc = new JSDOM(`<div class="GameNotes"><div class="${TOKENS.PinWindowButton}"></div><div class="${TOKENS.PinWindowButton}"></div></div>`).window.document;
	assert.equal(findPinButton(doc, resolveTokens(CLASS_MAP)), undefined);
	const single = new JSDOM(`<div class="GameNotes"><div id="b" class="${TOKENS.PinWindowButton}"></div></div>`).window.document;
	assert.equal(findPinButton(single, resolveTokens(CLASS_MAP))?.id, 'b');
});

/* ---------------------------------------------------------------- robustness */

test('popups with no window, closed windows and throwing documents are skipped without throwing', async () => {
	const notes = makePopupWindow({ kind: 'notes' });
	const closed = makePopupWindow({ kind: 'browser' });
	closed.window.close();
	const throwing = {
		get window() {
			return {
				closed: false,
				get document(): any {
					throw new Error('SecurityError: cross-origin');
				},
			};
		},
	};
	const popups = new Map<string, any>([
		['empty', { m_strName: 'gone_uid0', window: null }],
		['undefined', undefined],
		['closed', { window: closed.window }],
		['throwing', throwing],
		['notes', { window: notes.window }],
	]);
	const s = await setup({ popups });
	await s.openOverlay();
	assert.equal(notes.reactClicks.length, 1, 'the good popup is still pinned');
	assert.equal(closed.reactClicks.length, 0);
	const skipped = s.autopin.status().lastPass!.skipped;
	assert.ok(skipped.includes('popup without window'));
	assert.ok(skipped.some((x) => x.includes('cross-origin')));
});

test('missing or broken g_PopupManager, SteamClient and timers never throw', async () => {
	for (const win of [undefined, {}, { g_PopupManager: { GetPopups: () => { throw new Error('boom'); } } }]) {
		const sc = makeSteamClient();
		const timers = makeTimers();
		const out = makeConsole();
		const autopin = createAutoPin({ steamClient: sc.steamClient, win, timers, console: out.console });
		await autopin.start();
		sc.overlay(true);
		await timers.advance(5000);
		assert.ok(out.lines.some((l) => l.includes('cannot list popups')));
	}

	const broken = createAutoPin({
		steamClient: {},
		win: {},
		addWindowCreateHook: () => {
			throw new Error('no hook');
		},
		timers: {
			setTimeout: () => {
				throw new Error('no timers');
			},
			clearTimeout: () => {
				throw new Error('no timers');
			},
		},
		console: {
			log: () => {
				throw new Error('no console');
			},
			warn: () => {
				throw new Error('no console');
			},
		},
	});
	await broken.start();
	broken.run();
	broken.stop();
	assert.ok(broken.status().log.some((l) => l.includes('cannot register Overlay.RegisterForOverlayActivated')));
});

test('works without the window-create hook (overlay-open passes only)', async () => {
	const s = await setup({ noCreateHook: true });
	assert.ok(s.out.lines.some((l) => l.includes('AddWindowCreateHook unavailable')));
	await s.openOverlay();
	assert.equal(s.notes.reactClicks.length, 1);
});

test('a window created while the overlay is open is pinned after the debounce', async () => {
	const popups = new Map<string, any>();
	const s = await setup({ popups });
	await s.openOverlay();
	const notes = makePopupWindow({ kind: 'notes' });
	popups.set('notes', { window: notes.window });
	for (let i = 0; i < 5; i++) s.createHooks[0]({}); // a burst of create events
	await s.timers.advance(DEFAULT_OPTIONS.windowCreatedDelaysMs[0] + 10);
	assert.equal(notes.reactClicks.length, 1);
	await s.timers.advance(5000);
	assert.equal(notes.reactClicks.length, 1, 'still exactly one click');
});

test('stop() unregisters, cancels timers and ignores later events', async () => {
	const s = await setup();
	s.sc.overlay(true);
	s.autopin.stop();
	assert.deepEqual(s.sc.unregistered.sort(), ['lifetime', 'overlay']);
	assert.equal(s.timers.pending(), 0);
	s.sc.overlay(true);
	s.createHooks[0]({});
	await s.timers.advance(10_000);
	assert.equal(s.notes.reactClicks.length + s.browser.reactClicks.length, 0);
	assert.equal(s.autopin.status().stopped, true);
});

test('handled windows are forgotten when they disappear (no leak)', async () => {
	const s = await setup();
	await s.openOverlay();
	assert.equal(s.autopin.status().handledWindows, 2);
	s.popups.clear();
	s.autopin.run();
	assert.equal(s.autopin.status().handledWindows, 0);
});
