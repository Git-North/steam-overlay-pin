import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { DEFAULT_PATTERN } from '../frontend/probe/scanner-source';
import { describeStore, nameShape, scanPopups } from '../frontend/probe/popup-scan';
import { makeOverlayWindow } from './helpers';

/** SharedJSContext stand-in: an empty Steam UI page whose g_PopupManager lists the given popups. */
function makeShared(popups: Map<string, any>, overlayStore?: any) {
	const dom = new JSDOM('<!doctype html><title>SharedJSContext</title>', { url: 'https://steamloopback.host/index.html', runScripts: 'outside-only' });
	const win = dom.window as any;
	win.g_PopupManager = { GetPopups: () => popups };
	if (overlayStore) win.overlayStore = overlayStore;
	return win;
}

const external = new JSDOM('<!doctype html><title>secret page</title><p>private</p>', { url: 'https://example.com/private?q=1', runScripts: 'outside-only' });

function setup() {
	const notes = makeOverlayWindow('https://steamloopback.host/index.html');
	const popups = new Map<string, any>([
		['notes', { m_strName: 'notes_230410_uid13272', window: notes.window, m_bPinned: true, m_flOpacity: 0.8, m_strNoteText: 'my secret note', SetPinned() {} }],
		['menu', { m_strName: 'contextmenu_1_uid0', window: notes.window }],
		['web', { m_strName: 'browser_uid1', window: external.window }],
		['gone', { m_strName: 'closed_uid2', window: null }],
	]);
	return { notes, popups };
}

test('scans a same-origin popup page through SharedJSContext and finds the pin button', () => {
	const { popups } = setup();
	const win = makeShared(popups);
	const scans = scanPopups(win, { pattern: DEFAULT_PATTERN, tokens: { hx9a: 'OverlayPinnedView' } });

	assert.equal(scans.length, 4);
	const notes = scans[0];
	assert.equal(notes.nameShape, 'notes_#_uid#');
	assert.equal(notes.error, undefined);
	assert.equal(notes.result?.ok, true);
	assert.equal(notes.result?.origin, 'https://steamloopback.host');
	assert.ok(notes.result?.matches.some((m) => m.aria === 'Pin window'), 'pin button found inside the popup');
	assert.ok(notes.result?.matches.some((m) => m.known.includes('OverlayPinnedView')));
});

test('reports pin-looking popup state, sanitized, and never page text', () => {
	const { popups } = setup();
	const win = makeShared(popups);
	const [notes] = scanPopups(win, { pattern: DEFAULT_PATTERN });

	assert.equal(notes.state.m_bPinned, true);
	assert.equal(notes.state.m_flOpacity, 0.8);
	assert.equal(notes.state.SetPinned, '[function]');
	assert.ok(!('m_strNoteText' in notes.state), 'unrelated keys are not reported');

	const json = JSON.stringify(scanPopups(win, { pattern: DEFAULT_PATTERN }));
	for (const leak of ['secret note text', 'my secret note', 'example.com', 'private']) assert.ok(!json.includes(leak), `no "${leak}"`);
});

test('skips context menus, foreign pages and closed windows', () => {
	const { popups } = setup();
	const scans = scanPopups(makeShared(popups), { pattern: DEFAULT_PATTERN });
	assert.equal(scans[1].skipped, 'context menu');
	assert.equal(scans[2].skipped, 'not a Steam UI page');
	assert.equal(scans[3].skipped, 'no window');
	for (const s of scans.slice(1)) assert.equal(s.result, undefined);
});

test('does not change the popup page', () => {
	const { notes, popups } = setup();
	const before = notes.window.document.documentElement.outerHTML;
	scanPopups(makeShared(popups), { pattern: DEFAULT_PATTERN });
	assert.equal(notes.window.document.documentElement.outerHTML, before);
});

test('describeStore keeps names, booleans, numbers and Map sizes, hides strings', () => {
	class OverlayStore {
		m_bPinnedWindowsVisible = false;
		m_mapPinned = new Map([['12', true], ['note title', true]]);
		m_strLastUrl = 'https://example.com/x';
		TogglePinned() {}
	}
	const d = describeStore(new OverlayStore()) as any;
	assert.equal(d.present, true);
	assert.equal(d.ctor, 'OverlayStore');
	assert.ok(d.names.includes('TogglePinned'));
	assert.equal(d.state.m_bPinnedWindowsVisible, false);
	assert.deepEqual(d.maps.m_mapPinned, { size: 2, keys: ['12', '[text:10]'] });
	assert.ok(!JSON.stringify(d).includes('example.com'));
	assert.deepEqual(describeStore(undefined), { present: false });
});

test('nameShape keeps identifiers and replaces digits', () => {
	assert.equal(nameShape('desktopoverlay_uid13272'), 'desktopoverlay_uid#');
	assert.equal(nameShape('a name with spaces'), '[text:18]');
	assert.equal(nameShape(''), '');
});

test('accepts the iterator that GetPopups() really returns in Steam', () => {
	const { popups } = setup();
	const win = makeShared(popups);
	win.g_PopupManager = { GetPopups: () => popups.values() };
	const scans = scanPopups(win, { pattern: DEFAULT_PATTERN });
	assert.deepEqual(scans.map((s) => s.nameShape), ['notes_#_uid#', 'contextmenu_#_uid#', 'browser_uid#', 'closed_uid#']);
	assert.equal(scans[0].result?.ok, true);

	function* gen() { yield* popups.values(); }
	win.g_PopupManager = { GetPopups: gen };
	assert.equal(scanPopups(win, { pattern: DEFAULT_PATTERN }).length, 4);
});
