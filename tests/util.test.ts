import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskedOrigin, sanitizeValue, titleLabel, uiLabel } from '../frontend/probe/util';

test('uiLabel keeps strings made only of common UI words', () => {
	for (const s of ['Pin', 'Unpin', 'Pin window', 'Pin this window', 'Web Browser', 'Notes', 'Go back', 'Close', 'PinWindow', 'pin-window', 'Pinned!']) {
		assert.equal(uiLabel(s), s, s);
	}
	assert.equal(uiLabel('  Pin   window  '), 'Pin window', 'whitespace is normalised');
});

test('uiLabel reduces anything else to its length, so typed text cannot leak', () => {
	assert.equal(uiLabel('Buy milk'), '[text:8]');
	assert.equal(uiLabel('my bank PIN is 4821'), '[text:19]');
	assert.equal(uiLabel('Pin 4821'), '[text:8]', 'digits never pass');
	assert.equal(uiLabel('https://bank.example/a'), '[text:22]');
	assert.equal(uiLabel('Sabitle'), '[text:7]', 'not in the English word list');
	assert.equal(uiLabel('Pin ğ'), '[text:5]', 'non-ASCII never passes');
	assert.equal(uiLabel('pin '.repeat(20)), '[text:79]', 'too long, even though every word is fine');
	assert.equal(uiLabel('...'), '[text:3]', 'no words at all');
	assert.equal(uiLabel(42), '[text:2]');
});

test('uiLabel: empty input stays empty', () => {
	for (const v of ['', '   ', null, undefined]) assert.equal(uiLabel(v), '');
});

test('titleLabel also keeps identifier-like names that Steam chose, not the user', () => {
	for (const s of ['MainMenu_uid2', 'OverlayBrowser_Browser', 'SharedJSContext', 'notificationtoasts_uid2_desktop', 'Overlay', 'Steam', 'popup-0']) {
		assert.equal(titleLabel(s), s, s);
	}
	assert.equal(titleLabel('Weekend plans'), '[text:13]');
	assert.equal(titleLabel('Bob'), '[text:3]');
	assert.equal(titleLabel('My Bank - Account 12345'), '[text:23]');
	assert.equal(titleLabel('x'.repeat(100)), '[text:100]');
	assert.equal(titleLabel('a_'.repeat(50)), '[text:100]', 'identifier-like but too long');
	assert.equal(titleLabel(undefined), '');
});

test('maskedOrigin hides the host of ordinary sites but keeps Valve and local Steam hosts', () => {
	assert.equal(maskedOrigin('https://bank.example'), 'https://[host]');
	assert.equal(maskedOrigin('http://localhost:8080'), 'http://[host]');
	assert.equal(maskedOrigin('https://store.steampowered.com'), 'https://store.steampowered.com');
	assert.equal(maskedOrigin('https://steamcommunity.com'), 'https://steamcommunity.com');
	assert.equal(maskedOrigin('https://steamloopback.host'), 'https://steamloopback.host');
	assert.equal(maskedOrigin('https://evilsteampowered.com'), 'https://[host]');
	assert.equal(maskedOrigin('https://steampowered.com.evil.example'), 'https://[host]');
	assert.equal(maskedOrigin('devtools://devtools'), 'devtools://devtools');
	assert.equal(maskedOrigin(''), '');
});

test('sanitizeValue keeps numbers, booleans and digit strings; other strings shrink to their length', () => {
	const input = {
		appID: 480,
		gameID: '480',
		hasFocus: false,
		none: null,
		strURL: 'https://bank.example/x',
		nested: { note: 'dear diary', list: [1, 'two', { deep: { deeper: { deepest: 'x' } } }] },
	};
	assert.deepEqual(sanitizeValue(input), {
		appID: 480,
		gameID: '480',
		hasFocus: false,
		none: null,
		strURL: '[text:22]',
		nested: { note: '[text:10]', list: [1, '[text:3]', { deep: '[object]' }] },
	});
});

test('sanitizeValue copes with odd values and bounds its output', () => {
	assert.equal(sanitizeValue(Number.NaN), 'NaN');
	assert.equal(sanitizeValue(10n), '10');
	assert.equal(sanitizeValue(() => 1), '[function]');
	assert.equal(sanitizeValue(undefined), undefined);
	assert.equal((sanitizeValue(new Array(50).fill(1)) as unknown[]).length, 20);
	const wide = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, i]));
	assert.equal(Object.keys(sanitizeValue(wide) as object).length, 30);
	const evil = {
		get boom(): number {
			throw new Error('x');
		},
		ok: 1,
	};
	assert.deepEqual(sanitizeValue(evil), { boom: '[unreadable]', ok: 1 });
	JSON.stringify(sanitizeValue({ a: [1, { b: 2 }] })); // must stay serialisable
});
