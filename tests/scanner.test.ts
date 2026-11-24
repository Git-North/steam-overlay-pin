import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { DEFAULT_PATTERN, scannerExpression } from '../frontend/probe/scanner-source';
import type { ScannerOptions, ScannerResult } from '../frontend/probe/scanner-source';
import { titleLabel, uiLabel } from '../frontend/probe/util';
import { makeOverlayWindow } from './helpers';

const runRaw = (dom: JSDOM, opts: ScannerOptions = {}): unknown => (dom.window as any).eval(scannerExpression({ pattern: DEFAULT_PATTERN, ...opts }));

// Same as Runtime.evaluate with returnByValue: the result crosses the page boundary as JSON.
// (It also moves the objects out of jsdom's realm so deepEqual can compare prototypes.)
const run = (dom: JSDOM, opts: ScannerOptions = {}): ScannerResult => JSON.parse(JSON.stringify(runRaw(dom, opts)));

test('finds the pin button by aria-label and the container by its hashed class', () => {
	const dom = makeOverlayWindow();
	const result = run(dom, { tokens: { hx9a: 'OverlayPinnedView' } });

	assert.equal(result.ok, true);
	assert.equal(result.origin, 'https://steamloopback.host');
	assert.equal(result.path, '/routes/overlay');

	const button = result.matches.find((m) => m.aria === 'Pin window');
	assert.ok(button, 'pin button matched');
	assert.deepEqual(button.handlers, ['onClick']);
	assert.deepEqual(button.owners, ['PinButton', 'OverlayWindowChrome']);
	assert.equal(button.visible, true);
	assert.deepEqual(button.rect, { x: 10, y: 20, w: 24, h: 24 });
	assert.ok(button.props.includes('onClick') && !button.props.includes('children'), 'prop names only, no children');
	assert.equal(button.path, 'html.root > body.ui > div.OverlayPinnedView > div.chrome1 > button.pinbtn');

	const container = result.matches.find((m) => m.known.includes('OverlayPinnedView'));
	assert.ok(container, 'container matched through the class-token map');
	assert.equal(container.text, '', 'containers never report text');

	assert.deepEqual(result.classTokens, [['hx9a', 'OverlayPinnedView']]);
});

test('read-only and does not leak unrelated page content', () => {
	const dom = makeOverlayWindow();
	const before = dom.serialize();
	const result = run(dom, { tokens: { hx9a: 'OverlayPinnedView' } });
	assert.equal(dom.serialize(), before, 'DOM untouched');
	assert.ok(!JSON.stringify(result).includes('secret note text'), 'non-matching content is not reported');
});

test('does not match unrelated look-alikes (spinner, shipping)', () => {
	const dom = new JSDOM(
		'<body><div class="spinner" aria-label="Loading spinner"></div><button aria-label="Shipping info"></button><button aria-label="Unpin"></button></body>',
		{ url: 'https://steamloopback.host/x', runScripts: 'outside-only' },
	);
	const result = run(dom);
	assert.deepEqual(result.matches.map((m) => m.aria), ['Unpin']);
});

test('a hidden element is reported as not visible', () => {
	const dom = new JSDOM('<body><div class="hx9a" style="display:none">Close</div></body>', { url: 'https://steamloopback.host/x', runScripts: 'outside-only' });
	const result = run(dom, { tokens: { hx9a: 'OverlayPinnedView' } });
	assert.equal(result.matches.length, 1);
	assert.equal(result.matches[0].visible, false);
	assert.equal(result.matches[0].text, 'Close');
});

test('privacy: free text on a matching element shrinks to its length; ordinary UI labels pass', () => {
	const dom = new JSDOM(
		`<head><title>Weekend plans</title></head><body>
		  <div class="notes-area">Remember my bank PIN 4821</div>
		  <button class="pin-btn" aria-label="Pin window" title="Pin">Pin</button>
		  <a class="pin-tab" aria-label="Pin: Weekend plans" title="Weekend plans pin">Weekend plans</a>
		  <div class="notes-box" id="note-12345"></div>
		  <div class="notes-box2" id="My Secret Plan!"></div>
		</body>`,
		{ url: 'https://steamloopback.host/x', runScripts: 'outside-only' },
	);
	const result = run(dom);
	const by = (cls: string) => result.matches.find((m) => m.cls === cls)!;
	const redacted = /^\[text:\d+\]$/;

	assert.match(by('notes-area').text, redacted);
	assert.deepEqual([by('pin-btn').aria, by('pin-btn').title, by('pin-btn').text], ['Pin window', 'Pin', 'Pin']);
	assert.match(by('pin-tab').aria, redacted);
	assert.match(by('pin-tab').title, redacted);
	assert.match(by('pin-tab').text, redacted);
	assert.equal(by('notes-box').id, 'note-12345');
	assert.equal(by('notes-box2').id, '[id:15]');
	assert.equal(result.title, '[text:13]');

	const all = JSON.stringify(result);
	for (const leak of ['bank', '4821', 'Remember', 'Weekend', 'Secret Plan']) assert.ok(!all.includes(leak), `leaked: ${leak}`);
});

test('page-side label filtering agrees with the host-side uiLabel and titleLabel', () => {
	const samples = ['Pin', 'Unpin window', 'Buy milk', 'Pin 4821', 'OverlayBrowser_Browser', 'Bob', 'Web Browser', 'PinWindow', 'Sabitle', 'Pin ğ', 'x'.repeat(100), '', '   ', 'Go back!', '  Pin   window  ', 'https://bank.example/a'];
	for (const s of samples) {
		const dom = new JSDOM('<head><title></title></head><body><button class="pin-btn">x</button></body>', { url: 'https://steamloopback.host/x', runScripts: 'outside-only' });
		const doc = dom.window.document;
		doc.title = s;
		const button = doc.querySelector('button')!;
		button.setAttribute('aria-label', s);
		button.setAttribute('title', s);
		button.textContent = s;

		const result = run(dom);
		const m = result.matches[0];
		assert.equal(m.aria, uiLabel(s, 60), `aria ${JSON.stringify(s)}`);
		assert.equal(m.title, uiLabel(s, 60), `title attribute ${JSON.stringify(s)}`);
		assert.equal(m.text, uiLabel(s, 40), `text ${JSON.stringify(s)}`);
		assert.equal(result.title, titleLabel(doc.title, 80), `document title ${JSON.stringify(s)}`);
	}
});

test('token lookup ignores Object.prototype names', () => {
	const dom = new JSDOM('<body><div class="constructor toString hasOwnProperty">x</div></body>', { url: 'https://steamloopback.host/x', runScripts: 'outside-only' });
	const result = run(dom, { tokens: {} });
	assert.equal(result.matchCount, 0);
});

test('storage: reports key names and value shape, never values or URL-like keys', () => {
	const dom = makeOverlayWindow();
	const ls = dom.window.localStorage;
	ls.setItem('overlay_pinned_windows', JSON.stringify({ notes: { x: 1 }, 'https://secret.example/path': { y: 2 } }));
	ls.setItem('overlayOpacity', '0.6');
	ls.setItem('overlay_list', JSON.stringify([{ id: 1, url: 'https://secret.example/a' }]));
	ls.setItem('unrelated', 'zzz');

	const result = run(dom, { elements: false });
	assert.equal(result.matches.length, 0, 'elements: false skips the DOM walk');
	assert.equal(result.storageKeyCount, 4);
	const byKey = Object.fromEntries(result.storage.map((s) => [s.key, s]));
	assert.deepEqual(Object.keys(byKey).sort(), ['overlayOpacity', 'overlay_list', 'overlay_pinned_windows']);
	assert.deepEqual(byKey.overlay_pinned_windows.shape, { type: 'object', keys: ['notes', '[other]'] });
	assert.deepEqual(byKey.overlay_list.shape, { type: 'array', length: 1, itemKeys: ['id', 'url'] });
	assert.deepEqual(byKey.overlayOpacity.shape, { type: 'number' });
	const text = JSON.stringify(result);
	assert.ok(!text.includes('secret.example'), 'no URLs from stored values');
	assert.ok(!text.includes('zzz'));
});

test('storage: key names that are not plain identifiers are masked', () => {
	const dom = makeOverlayWindow();
	const ls = dom.window.localStorage;
	ls.setItem('overlay_pinned:https://secret.example/x', '1');
	ls.setItem('overlay my secret note title', '1');
	ls.setItem('overlay.pinned@v2', '1');

	const result = run(dom, { elements: false });
	const keys = result.storage.map((s) => s.key).sort();
	assert.equal(keys.filter((k) => /^\[key:\d+\]$/.test(k)).length, 2);
	assert.ok(keys.includes('overlay.pinned@v2'));
	assert.ok(!JSON.stringify(result).match(/secret/));
});

test('caps the number of matches and says so', () => {
	const html = '<body>' + '<div aria-label="Pin item"></div>'.repeat(300) + '</body>';
	const dom = new JSDOM(html, { url: 'https://steamloopback.host/x', runScripts: 'outside-only' });
	const result = run(dom, { maxMatches: 25 });
	assert.equal(result.matches.length, 25);
	assert.equal(result.matchCount, 300);
	assert.equal(result.truncated, true);
});

test('an invalid pattern fails soft', () => {
	const dom = makeOverlayWindow();
	const result = run(dom, { pattern: '(' });
	assert.equal(result.ok, false);
	assert.match(result.errors[0], /^pattern:/);
});

test('raw result is plain JSON data (no functions, DOM nodes or cycles) as Runtime.evaluate returnByValue needs', () => {
	const dom = makeOverlayWindow();
	const raw = runRaw(dom, { tokens: { hx9a: 'OverlayPinnedView' } });
	const json = JSON.stringify(raw); // throws on cycles
	assert.ok(json.length > 100);
	const reparsed = JSON.parse(json);
	assert.equal(reparsed.matches.length, (raw as any).matches.length);
});
