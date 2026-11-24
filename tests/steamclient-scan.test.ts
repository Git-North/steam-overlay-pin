import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectClassHits, isOverlayLike, isPinLike, scanSteamClient } from '../frontend/probe/steamclient-scan';

test('isPinLike matches pin words, not look-alikes', () => {
	for (const yes of ['PinWindow', 'SetPinned', 'unpinWindow', 'TogglePinnedView', 'SetRemoteDevicePIN', 'pin']) assert.equal(isPinLike(yes), true, yes);
	for (const no of ['SetSpinnerStyle', 'ShippingInfo', 'GetOpinion', 'MappingTable', 'Typing', 'Pinch']) assert.equal(isPinLike(no), false, no);
});

test('isOverlayLike', () => {
	assert.equal(isOverlayLike('RegisterForOverlayActivated'), true);
	assert.equal(isOverlayLike('GetNotes'), true);
	assert.equal(isOverlayLike('InGameChat'), true);
	assert.equal(isOverlayLike('GetAppDetails'), false);
});

test('scanSteamClient lists names, flags pin/overlay candidates, survives hostile getters', () => {
	class Fancy {
		hidden() {}
	}
	(Fancy.prototype as any).TogglePinned = function () {};

	const sc: any = {
		Overlay: { GetOverlayBrowserInfo() {}, RegisterForOverlayActivated() {}, SetOverlayState() {}, PinWindow() {} },
		Window: { SetKeyFocus() {}, Minimize() {} },
		GameNotes: { GetNotes() {} },
		Settings: { SetSpinnerStyle() {} },
		Fancy: new Fancy(),
		Version: '1.2.3',
		Nothing: null,
	};
	Object.defineProperty(sc, 'Exploding', {
		enumerable: true,
		get() {
			throw new Error('boom');
		},
	});
	const win: any = { g_PopupManager: {}, g_Other: 1, OverlayThing: 2, boring: 3, SomePinState: 4 };

	const scan = scanSteamClient(sc, win);

	assert.deepEqual(scan.modules.Overlay, ['GetOverlayBrowserInfo', 'PinWindow', 'RegisterForOverlayActivated', 'SetOverlayState']);
	assert.deepEqual(scan.modules.Version, [], 'primitive modules are kept, with no names');
	assert.ok(scan.moduleCount >= 7);
	assert.ok(scan.pinLike.includes('Overlay.PinWindow'));
	assert.ok(scan.pinLike.includes('Fancy.TogglePinned'), 'prototype methods are found');
	assert.ok(!scan.pinLike.includes('Settings.SetSpinnerStyle'));
	assert.ok(scan.overlayLike.includes('Overlay.SetOverlayState'));
	assert.ok(scan.overlayLike.includes('GameNotes.GetNotes'));
	assert.ok(!scan.overlayLike.includes('Window.Minimize'));
	assert.ok(scan.errors.some((e) => e.startsWith('Exploding:') && e.includes('boom')));
	assert.deepEqual(scan.windowGlobals, ['OverlayThing', 'SomePinState', 'g_Other', 'g_PopupManager']);
});

test('scanSteamClient does not throw on a missing SteamClient', () => {
	const scan = scanSteamClient(undefined, undefined);
	assert.equal(scan.moduleCount, 0);
});

test('collectClassHits keeps pin/overlay names with their hashed tokens and de-duplicates', () => {
	const hits = collectClassHits([
		{ OverlayPinnedView: 'hx9a', Unrelated: 'zz1', OverlayNotes: 'n0tes' },
		{ OverlayPinnedView: 'hx9a', PinnedViewTabs: 'tabs1' },
		null as any,
	]);
	assert.deepEqual(hits, [
		{ name: 'OverlayPinnedView', token: 'hx9a' },
		{ name: 'OverlayNotes', token: 'n0tes' },
		{ name: 'PinnedViewTabs', token: 'tabs1' },
	]);
	assert.deepEqual(collectClassHits(undefined), []);
});
