import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAutoPin } from '../frontend/autopin';
import { createRemote } from '../frontend/remote';
import { CLASS_MAP, makeConsole, makePopupWindow, makeShared, makeSteamClient, makeTimers } from './helpers';

/** A popup of one of the other pinnable kinds: the marker class sits on div.PopupFullWindow, as in Steam. */
function makeKindPopup(cls: string, pinned = false) {
	const p = makePopupWindow({ kind: 'other', pinned });
	p.window.document.querySelector('.PopupFullWindow').classList.add(cls);
	return p;
}

async function setup(o: { steamOpensOverlay?: boolean; clickWorks?: boolean; closeReportMs?: number } = {}) {
	const notes = makePopupWindow({ kind: 'notes', ...(o.clickWorks === false ? { onClick: () => undefined } : {}) });
	const browser = makePopupWindow({ kind: 'browser', pinned: true });
	const achievements = makeKindPopup('Achievements');
	const guides = makeKindPopup('OverlayBrowser_Guides');
	const other = makePopupWindow({ kind: 'other' });
	const popups = new Map<string, any>([
		['notes', { window: notes.window }],
		['browser', { window: browser.window }],
		['achievements', { window: achievements.window }],
		['guides', { window: guides.window }],
		['other', { window: other.window }],
	]);
	const win = makeShared(popups);
	const sc = makeSteamClient();
	const timers = makeTimers();
	const out = makeConsole();
	const overlayCalls: Array<[string, number]> = [];
	(sc.steamClient.Overlay as any).SetOverlayState = (gameId: string, state: number) => {
		overlayCalls.push([gameId, state]);
		// Steam reports the change ~6-18 ms later; closeReportMs makes the "closed" report arrive later still
		const delay = state === 0 ? (o.closeReportMs ?? 10) : 10;
		if (o.steamOpensOverlay !== false) timers.setTimeout(() => sc.overlay(state !== 0, Number(gameId)), delay);
	};
	const autopin = createAutoPin({ steamClient: sc.steamClient, win, getClassModules: () => CLASS_MAP, timers, console: out.console });
	await autopin.start();
	const remote = createRemote({ steamClient: sc.steamClient, win, autopin, getClassModules: () => CLASS_MAP, timers, now: () => timers.clock() });
	/** send one request and let timers run until it answers */
	async function send(req: unknown, stepMs = 50, maxMs = 10000): Promise<any> {
		let answer: string | undefined;
		remote.command(typeof req === 'string' ? req : JSON.stringify(req)).then((a) => (answer = a));
		for (let t = 0; answer === undefined && t <= maxMs; t += stepMs) await timers.advance(stepMs);
		assert.ok(answer !== undefined, 'no answer');
		return JSON.parse(answer!);
	}
	return { notes, browser, achievements, guides, other, sc, timers, autopin, remote, overlayCalls, send };
}

test('list: names every pinnable window it finds and its pin state; other popups are left out', async () => {
	const t = await setup();
	t.sc.overlay(true);
	const r = await t.send({ cmd: 'list' });
	assert.equal(r.ok, true);
	assert.equal(r.overlayOpen, true);
	assert.equal(r.appId, 230410);
	assert.deepEqual(
		r.windows.map((w: any) => [w.window, w.pinned]),
		[
			['notes', false],
			['browser', true],
			['achievements', false],
			['guides', false],
		],
	);
});

test('pin with the overlay open: clicks once, reports the change, no overlay flash', async () => {
	const t = await setup();
	t.sc.overlay(true);
	const r = await t.send({ cmd: 'pin', window: 'notes' });
	assert.equal(r.ok, true);
	assert.deepEqual(r.results, [{ window: 'notes', before: false, pinned: true, changed: true }]);
	assert.equal(t.notes.reactClicks.length, 1);
	assert.equal('refreshed' in r, false);
	assert.deepEqual(t.overlayCalls, []);
});

test('an already pinned window is not clicked', async () => {
	const t = await setup();
	t.sc.overlay(true);
	const r = await t.send({ cmd: 'pin', window: 'browser' });
	assert.equal(r.ok, true);
	assert.deepEqual(r.results, [{ window: 'browser', before: true, pinned: true, changed: false }]);
	assert.equal(t.browser.reactClicks.length, 0);
});

test('unpin from the CLI is respected by auto-pin', async () => {
	const t = await setup();
	t.sc.overlay(true);
	await t.send({ cmd: 'pin', window: 'notes' });
	const r = await t.send({ cmd: 'unpin', window: 'notes' });
	assert.equal(r.results[0].pinned, false);
	await t.timers.advance(5000); // auto-pin's overlay-open passes
	assert.equal(t.notes.isPinned(), false);
	assert.equal(t.notes.reactClicks.length, 2);
});

test('a CLI unpin before auto-pin got to the window also sticks', async () => {
	const t = await setup();
	t.sc.overlay(true);
	t.notes.userClick(); // pinned by the user, auto-pin has not looked yet
	t.notes.reactClicks.length = 0;
	await t.send({ cmd: 'unpin', window: 'notes' });
	await t.timers.advance(5000);
	assert.equal(t.notes.isPinned(), false);
	assert.equal(t.notes.reactClicks.length, 1);
});

test('with the overlay closed: clicks the hidden button, then opens and closes the overlay from code', async () => {
	const t = await setup();
	t.sc.overlay(true, 1091500);
	t.sc.overlay(false, 1091500);
	t.notes.setHidden(true);
	const r = await t.send({ cmd: 'pin', window: 'notes' }, 5);
	assert.equal(r.ok, true);
	assert.equal(r.results[0].changed, true);
	assert.equal(r.refreshed, true);
	assert.deepEqual(t.overlayCalls, [
		['1091500', 2],
		['1091500', 0],
	]);
	await t.timers.advance(5000);
	assert.equal(t.autopin.status().overlayOpen, false);
	assert.equal(t.notes.reactClicks.length, 1, 'auto-pin must not click during the flash');
});

test('a second change right after a flash, before Steam reports the overlay closed, still flashes', async () => {
	// real Steam: "pin timer" then at once "pin guides" -> guides was pinned but never shown, because Steam still
	// reported the overlay open from the first flash and the second request skipped its own flash
	const t = await setup({ closeReportMs: 300 });
	t.sc.overlay(true, 1091500);
	t.sc.overlay(false, 1091500);
	const first = await t.send({ cmd: 'pin', window: 'notes' }, 5);
	assert.equal(first.refreshed, true);
	assert.equal(t.autopin.status().overlayOpen, true, 'Steam has not reported the close yet');
	const second = await t.send({ cmd: 'pin', window: 'achievements' }, 5);
	assert.equal(second.overlayOpen, false);
	assert.equal(second.refreshed, true);
	assert.deepEqual(t.overlayCalls, [
		['1091500', 2],
		['1091500', 0],
		['1091500', 2],
		['1091500', 0],
	]);
});

test('an overlay the user opens after a flash counts as open again', async () => {
	const t = await setup({ closeReportMs: 300 });
	t.sc.overlay(true, 1091500);
	t.sc.overlay(false, 1091500);
	await t.send({ cmd: 'pin', window: 'notes' }, 5);
	await t.timers.advance(400); // Steam reports the flash's close
	t.sc.overlay(true, 1091500); // the user presses Shift+Tab
	const before = t.overlayCalls.length;
	const r = await t.send({ cmd: 'pin', window: 'achievements' });
	assert.equal(r.overlayOpen, true);
	assert.equal('refreshed' in r, false);
	assert.equal(t.overlayCalls.length, before, 'no flash while the user has the overlay open');
});

test('--no-refresh: no overlay flash', async () => {
	const t = await setup();
	t.sc.overlay(true);
	t.sc.overlay(false);
	const r = await t.send({ cmd: 'pin', window: 'notes', refresh: false });
	assert.equal(r.refreshed, false);
	assert.deepEqual(t.overlayCalls, []);
});

test('no flash when nothing changed', async () => {
	const t = await setup();
	t.sc.overlay(true);
	t.sc.overlay(false);
	const r = await t.send({ cmd: 'pin', window: 'browser' });
	assert.equal('refreshed' in r, false);
	assert.deepEqual(t.overlayCalls, []);
});

test('no running game known with the overlay closed: says so instead of flashing', async () => {
	const t = await setup();
	const r = await t.send({ cmd: 'pin', window: 'notes' });
	assert.equal(r.ok, true);
	assert.equal(r.refreshed, false);
	assert.match(r.refreshError, /no running game/);
	assert.deepEqual(t.overlayCalls, []);
});

test('the game id from app lifetime is used when the overlay never reported one', async () => {
	const t = await setup();
	t.sc.lifetime(true, 570);
	const r = await t.send({ cmd: 'pin', window: 'notes' }, 5);
	assert.equal(r.refreshed, true);
	assert.deepEqual(t.overlayCalls[0], ['570', 2]);
});

test('Steam never reports the overlay open: times out, a late open is still closed, a later one is the user\'s', async () => {
	const t = await setup({ steamOpensOverlay: false });
	t.sc.overlay(true);
	t.sc.overlay(false);
	const r = await t.send({ cmd: 'pin', window: 'notes' });
	assert.equal(r.refreshed, false);
	assert.match(r.refreshError, /did not report the overlay open/);
	t.sc.overlay(true); // late, within the close window
	assert.deepEqual(t.overlayCalls.at(-1), ['230410', 0]);
	t.sc.overlay(false);
	await t.timers.advance(10000);
	const before = t.overlayCalls.length;
	t.sc.overlay(true); // the user opens the overlay much later: leave it open
	assert.equal(t.overlayCalls.length, before);
});

test('the user opening the overlay is never closed when no refresh is pending', async () => {
	const t = await setup();
	t.sc.overlay(true);
	t.sc.overlay(false);
	t.sc.overlay(true);
	assert.deepEqual(t.overlayCalls, []);
});

test('pin all pins every unpinned window; toggle flips one', async () => {
	const t = await setup();
	t.sc.overlay(true);
	const r = await t.send({ cmd: 'pin', window: 'all' });
	assert.equal(r.ok, true);
	assert.deepEqual(
		r.results.map((x: any) => [x.window, x.changed, x.pinned]),
		[
			['notes', true, true],
			['browser', false, true],
			['achievements', true, true],
			['guides', true, true],
		],
	);
	const tg = await t.send({ cmd: 'toggle', window: 'guides' });
	assert.deepEqual(tg.results, [{ window: 'guides', before: true, pinned: false, changed: true }]);
});

test('a click that does not change the pin is reported as a failure', async () => {
	const t = await setup({ clickWorks: false });
	t.sc.overlay(true);
	const r = await t.send({ cmd: 'pin', window: 'notes' });
	assert.equal(r.ok, false);
	assert.match(r.error, /notes: clicked the pin button but the pin state did not change/);
});

test('bad requests get an error answer, never an exception', async () => {
	const t = await setup();
	const cases: Array<[unknown, RegExp]> = [
		['not json', /bad JSON/],
		['[1,2]', /unknown command/],
		['null', /must be a JSON object/],
		[{ cmd: 'explode' }, /unknown command "explode"/],
		[{ cmd: 'pin', window: 'friends' }, /unknown window "friends"/],
		[{ cmd: 'pin' }, /unknown window undefined/],
		[{ cmd: 'toggle', window: 'all' }, /toggle needs one window/],
		[{ cmd: 'pin', window: 'timer' }, /no timer window is open/],
	];
	for (const [req, re] of cases) {
		const r = await t.send(req);
		assert.equal(r.ok, false, String(req));
		assert.match(r.error, re);
	}
});

test('a broken popup manager is an error answer', async () => {
	const t = await setup();
	const win = makeShared(new Map());
	win.g_PopupManager = undefined;
	const remote = createRemote({ steamClient: t.sc.steamClient, win, autopin: t.autopin, timers: t.timers });
	const r = JSON.parse(await remote.command('{"cmd":"list"}'));
	assert.equal(r.ok, false);
	assert.match(r.error, /cannot list Steam popups/);
});

test('requests run one at a time', async () => {
	const t = await setup();
	t.sc.overlay(true);
	const answers: any[] = [];
	t.remote.command('{"cmd":"toggle","window":"notes"}').then((a) => answers.push(JSON.parse(a)));
	t.remote.command('{"cmd":"toggle","window":"notes"}').then((a) => answers.push(JSON.parse(a)));
	await t.timers.flush(); // let the first request start before auto-pin's first pass
	await t.timers.advance(2000);
	assert.equal(answers.length, 2);
	assert.deepEqual(
		answers.map((a) => [a.results[0].before, a.results[0].pinned]),
		[
			[false, true],
			[true, false],
		],
	);
});

test('status answers with the plugin state', async () => {
	const t = await setup();
	t.sc.overlay(true);
	const r = await t.send({ cmd: 'status' });
	assert.equal(r.ok, true);
	assert.equal(r.started, true);
	assert.equal(r.overlayOpen, true);
	assert.deepEqual(r.settings, { notes: true, browser: true });
	assert.deepEqual(r.windows, ['notes', 'browser', 'achievements', 'timer', 'guides', 'discussions']);
});

test('stop removes the overlay listener', async () => {
	const t = await setup({ steamOpensOverlay: false });
	t.sc.overlay(true);
	t.sc.overlay(false);
	await t.send({ cmd: 'pin', window: 'notes' });
	t.remote.stop();
	t.sc.overlay(true);
	assert.deepEqual(t.overlayCalls, [['230410', 2]]);
});

