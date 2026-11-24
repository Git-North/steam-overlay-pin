import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyTarget, enumeratePopups, listTargets, pickScanTargets, scanTarget, summarizeWindowContext } from '../frontend/probe/targets';
import { makeFakeCdp, makeOverlayWindow, makeTimers } from './helpers';

const overlayTarget = { targetId: 'T-overlay', type: 'page', title: 'OverlayBrowser_Browser', url: 'https://steamloopback.host/routes/overlay?appid=1#frag' };

test('classifyTarget keeps Steam UI titles but strips query and fragment', () => {
	const t = classifyTarget(overlayTarget);
	assert.deepEqual(t, {
		targetId: 'T-overlay',
		type: 'page',
		kind: 'steam-ui',
		title: 'OverlayBrowser_Browser',
		url: 'https://steamloopback.host/routes/overlay',
		attached: false,
		sharedContext: false,
		overlayLike: true,
	});
});

test('classifyTarget hides what the user browses: external pages lose title, host, path and query', () => {
	const t = classifyTarget({ targetId: 'T-ext', type: 'page', title: 'My Bank - Account 12345', url: 'https://bank.example/accounts/12345?token=abc#x', attached: true });
	assert.equal(t.kind, 'external');
	assert.equal(t.title, '[external]');
	assert.equal(t.url, 'https://[host]');
	assert.ok(!JSON.stringify(t).match(/bank|12345|token|accounts/));
});

test('classifyTarget keeps the origin of Valve-owned sites, which are not browsing history', () => {
	const t = classifyTarget({ targetId: 'T-store', type: 'page', title: 'Store', url: 'https://store.steampowered.com/app/10?x=1' });
	assert.deepEqual([t.kind, t.title, t.url], ['external', '[external]', 'https://store.steampowered.com']);
});

test('classifyTarget only trusts the exact Steam UI host, not look-alikes', () => {
	for (const url of ['https://evilsteamloopback.host/routes/overlay', 'https://steamloopback.host.evil.example/x', 'http://localhost/steamloopback.host']) {
		assert.equal(classifyTarget({ targetId: 'x', type: 'page', title: 'Overlay', url }).kind, 'external', url);
	}
});

test('classifyTarget: Steam UI titles are kept only when they look like window names or UI words', () => {
	const mk = (title: string, url = 'https://steamloopback.host/x') => classifyTarget({ targetId: 't', type: 'page', title, url });
	assert.equal(mk('MainMenu_uid2').title, 'MainMenu_uid2');
	assert.equal(mk('Notes').title, 'Notes');
	assert.equal(mk('Weekend plans').title, '[text:13]');
	assert.equal(mk('Weekend plans', 'about:blank').title, '[text:13]', 'blank pages too');
});

test('classifyTarget flags the shared JS context and overlay-looking pages', () => {
	const shared = classifyTarget({ targetId: 's', type: 'page', title: 'SharedJSContext', url: 'https://steamloopback.host/index.html' });
	assert.deepEqual([shared.sharedContext, shared.overlayLike], [true, false]);
	const notes = classifyTarget({ targetId: 'n', type: 'page', title: 'Weekend plans', url: 'https://steamloopback.host/routes/overlay/notes' });
	assert.deepEqual([notes.sharedContext, notes.overlayLike], [false, true], 'decided on the real title and path, before any masking');
});

test('classifyTarget handles blank, odd schemes and garbage', () => {
	assert.equal(classifyTarget({ targetId: 'a', type: 'page', url: 'about:blank', title: 'x' }).kind, 'blank');
	assert.equal(classifyTarget({ targetId: 'b', type: 'other', url: 'devtools://devtools/bundled/x.html?secret=1', title: 'DevTools' }).kind, 'other');
	assert.equal(classifyTarget({}).kind, 'blank');
	assert.equal(classifyTarget(null).kind, 'blank');
});

test('pickScanTargets: Steam UI pages only, overlay-looking first, shared context skipped, capped', () => {
	const mk = (id: string, title: string, url = 'https://steamloopback.host/x') => classifyTarget({ targetId: id, type: 'page', title, url });
	const targets = [
		mk('1', 'SharedJSContext'),
		mk('2', 'MainMenu_uid2'),
		classifyTarget({ targetId: '3', type: 'page', title: 'ext', url: 'https://example.com/a' }),
		mk('4', 'OverlayBrowser_Browser'),
		classifyTarget({ targetId: '5', type: 'service_worker', title: 'sw', url: 'https://steamloopback.host/sw.js' }),
		mk('6', 'QuickAccess_uid2'),
	];
	assert.deepEqual(pickScanTargets(targets, 10).map((t) => t.targetId), ['4', '2', '6']);
	assert.deepEqual(pickScanTargets(targets, 1).map((t) => t.targetId), ['4']);
});

test('scanTarget: attach, evaluate with the session, detach; returns the scanner result', async () => {
	const dom = makeOverlayWindow();
	const cdp = makeFakeCdp([overlayTarget], { 'T-overlay': dom });
	const timers = makeTimers();
	const target = classifyTarget(overlayTarget);
	const scan = await scanTarget(cdp, target, { tokens: { hx9a: 'OverlayPinnedView' } }, 1000, timers);

	assert.equal(scan.error, undefined);
	assert.ok(scan.result?.matches.some((m) => m.aria === 'Pin window'));
	assert.deepEqual(cdp.calls.map((c) => c.method), ['Target.attachToTarget', 'Runtime.evaluate', 'Target.detachFromTarget']);
	assert.equal(cdp.calls[1].sessionId, 'S-T-overlay', 'evaluate runs inside the attached session');
	assert.equal(cdp.calls[2].params.sessionId, 'S-T-overlay', 'detach names the same session');
	assert.equal(cdp.calls[0].params.flatten, true);
	assert.equal(cdp.calls[1].params.returnByValue, true);
});

test('scanTarget: evaluate failure is reported and the session is still detached', async () => {
	const cdp = makeFakeCdp([overlayTarget], {}); // no window -> evaluate returns exceptionDetails
	const scan = await scanTarget(cdp, classifyTarget(overlayTarget), {}, 1000, makeTimers());
	assert.match(scan.error ?? '', /no such session/);
	assert.equal(cdp.calls.at(-1)?.method, 'Target.detachFromTarget');
});

test('scanTarget: attach failure is reported and nothing is detached', async () => {
	const cdp = makeFakeCdp([overlayTarget], {});
	cdp.failOn.add('Target.attachToTarget');
	const scan = await scanTarget(cdp, classifyTarget(overlayTarget), {}, 1000, makeTimers());
	assert.match(scan.error ?? '', /attachToTarget failed/);
	assert.ok(!cdp.calls.some((c) => c.method === 'Target.detachFromTarget'));
});

test('scanTarget: a CDP call that never answers times out instead of hanging', async () => {
	const timers = makeTimers();
	const cdp = { send: () => new Promise<any>(() => undefined) };
	const pending = scanTarget(cdp, classifyTarget(overlayTarget), {}, 500, timers);
	await timers.advance(500);
	const scan = await pending;
	assert.match(scan.error ?? '', /timed out after 500ms/);
});

test('listTargets maps and redacts', async () => {
	const cdp = makeFakeCdp([overlayTarget, { targetId: 'T-ext', type: 'page', title: 'secret', url: 'https://bank.example/login?token=abc' }], {});
	const list = await listTargets(cdp, 1000, makeTimers());
	assert.deepEqual(list.map((t) => [t.targetId, t.kind, t.title]), [['T-overlay', 'steam-ui', 'OverlayBrowser_Browser'], ['T-ext', 'external', '[external]']]);
});

test('enumeratePopups copes with arrays, Maps and GetPopups(), and masks external windows', () => {
	const popup = (name: string, href: string, title: string) => ({ m_strName: name, window: { location: { href }, document: { title } } });
	const steam = popup('OverlayBrowser_Browser', 'https://steamloopback.host/routes/overlay?x=1', 'Overlay');
	const ext = popup('web', 'https://bank.example/a?token=1', 'Secret title');

	for (const pm of [
		{ GetPopups: () => [steam, ext] },
		{ m_mapPopups: new Map([['a', steam], ['b', ext]]) },
		{ m_rgPopups: [steam, ext] },
	]) {
		const out = enumeratePopups({ g_PopupManager: pm });
		assert.equal(out.length, 2);
		assert.deepEqual([out[0].name, out[0].title, out[0].url], ['OverlayBrowser_Browser', 'Overlay', 'https://steamloopback.host/routes/overlay']);
		assert.deepEqual([out[1].title, out[1].url], ['[external]', 'https://[host]']);
	}
	assert.deepEqual(enumeratePopups({}), []);
	assert.deepEqual(enumeratePopups({ g_PopupManager: { GetPopups: () => { throw new Error('x'); } } }), []);
});

test('enumeratePopups accepts any iterable from GetPopups(), as Millennium itself does with Array.from', () => {
	const steam = { m_strName: 'OverlayBrowser_Browser', window: { location: { href: 'https://steamloopback.host/routes/overlay' }, document: { title: 'Overlay' } } };
	for (const list of [new Set([steam]), (function* () { yield steam; })()]) {
		const out = enumeratePopups({ g_PopupManager: { GetPopups: () => list } });
		assert.deepEqual(out.map((p) => p.name), ['OverlayBrowser_Browser']);
	}
});

test('enumeratePopups: names and titles that look typed by a person are reduced to their length', () => {
	const popup = (fields: object, href = 'https://steamloopback.host/routes/chat', title = 'Weekend plans') => ({ ...fields, window: { location: { href }, document: { title } } });
	const out = enumeratePopups({ g_PopupManager: { GetPopups: () => [popup({ m_strName: 'Bob Smith' }), popup({ m_strTitle: 'Bob' }), popup({ m_strName: 'MainMenu_uid2' })] } });
	assert.deepEqual(out.map((p) => p.name), ['[text:9]', '', 'MainMenu_uid2'], 'a title is not a name, and typed names shrink');
	assert.deepEqual(out.map((p) => p.title), ['[text:13]', '[text:13]', '[text:13]']);
	assert.ok(!JSON.stringify(out).match(/Bob|Weekend/));
});

test('enumeratePopups only trusts the exact Steam UI host', () => {
	const out = enumeratePopups({ g_PopupManager: { GetPopups: () => [{ m_strName: 'x_1', window: { location: { href: 'https://evilsteamloopback.host/a?b=1' }, document: { title: 'Overlay' } } }] } });
	assert.deepEqual([out[0].title, out[0].url], ['[external]', 'https://[host]']);
});

test('summarizeWindowContext returns shape, not content', () => {
	const ctx = { m_strName: 'Notes', m_popup: {}, secretField: 'do not log values', other: 1 };
	const s = summarizeWindowContext(ctx);
	assert.equal(s.name, 'Notes');
	assert.equal(s.hasWindow, true);
	assert.deepEqual(s.keys, ['m_popup', 'm_strName', 'other', 'secretField']);
	assert.ok(!JSON.stringify(s).includes('do not log values'));
});

test('summarizeWindowContext: a typed name shrinks and a title is never used as a name', () => {
	assert.equal(summarizeWindowContext({ m_strName: 'Weekend plans' }).name, '[text:13]');
	assert.equal(summarizeWindowContext({ m_strTitle: 'Bob' }).name, '');
	assert.equal(summarizeWindowContext(null).name, '');
});
