import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Plugin } from 'esbuild';
import { CLASS_MAP, makePopupWindow, makeTimers } from './helpers';

/**
 * Bundles the real frontend/index.tsx (the Millennium glue) with stand-ins for the two virtual modules the
 * Millennium compiler provides ('millennium' and the JSX runtime), then runs the bundle in a fresh VM with fake
 * Steam globals. This checks the wiring, not Steam itself.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(here, '../frontend/index.tsx');

const STUBS: Record<string, string> = {
	millennium: `
		export const definePlugin = (fn) => fn;
		export const Field = (props) => ({ field: props });
		export const Millennium = { AddWindowCreateHook: (cb) => globalThis.__windowHooks.push(cb) };
		export const classMapList = globalThis.__classMap;
	`,
	'react/jsx-runtime': `
		export const jsx = (type, props) => ({ type, props });
		export const jsxs = jsx;
		export const Fragment = 'fragment';
	`,
};

const stubPlugin: Plugin = {
	name: 'millennium-stubs',
	setup(b) {
		b.onResolve({ filter: /^(millennium|react\/jsx-runtime)$/ }, (args) => ({ path: args.path, namespace: 'stub' }));
		b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({ contents: STUBS[args.path], loader: 'js' }));
	},
};

async function bundle(): Promise<string> {
	const out = await build({
		entryPoints: [entry],
		bundle: true,
		write: false,
		format: 'cjs',
		target: 'es2020',
		jsx: 'automatic',
		tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
		plugins: [stubPlugin],
		logLevel: 'silent',
	});
	return out.outputFiles[0].text;
}

function makeSandbox(settings: string | Error = '{"notes":true,"browser":true}') {
	const timers = makeTimers();
	const logs: string[] = [];
	const cbs: Record<string, (...a: any[]) => void> = {};
	const registered: string[] = [];
	const unregistered: string[] = [];
	const reg = (name: string) => (cb: (...a: any[]) => void) => {
		cbs[name] = cb;
		registered.push(name);
		return { unregister: () => unregistered.push(name) };
	};
	const notes = makePopupWindow({ kind: 'notes' });
	const popups = new Map([['notes', { window: notes.window }]]);
	const sandbox: any = {
		console: { log: (...a: any[]) => logs.push(a.join(' ')), warn: (...a: any[]) => logs.push('WARN ' + a.join(' ')), error: () => undefined },
		SteamClient: {
			Overlay: { RegisterForOverlayActivated: reg('overlay') },
			GameSessions: { RegisterForAppLifetimeNotifications: reg('lifetime') },
		},
		backend: {
			get_settings: async () => {
				if (settings instanceof Error) throw settings;
				return settings;
			},
		},
		window: {
			setTimeout: (fn: () => void, ms: number) => timers.setTimeout(fn, ms),
			clearTimeout: (h: number) => timers.clearTimeout(h),
			g_PopupManager: { GetPopups: () => popups.values() },
		},
		__windowHooks: [] as Array<(ctx: unknown) => void>,
		__classMap: CLASS_MAP,
		module: { exports: {} as any },
	};
	sandbox.exports = sandbox.module.exports;
	return { sandbox, timers, logs, cbs, registered, unregistered, notes };
}

test('index.tsx wires the auto-pinner to Steam, the backend settings and the settings panel', async () => {
	const code = await bundle();
	const s = makeSandbox('{"notes":true,"browser":false}');
	vm.runInNewContext(code, s.sandbox);
	const run = s.sandbox.module.exports.default as () => any;
	assert.equal(typeof run, 'function');

	const plugin = run();
	assert.equal(plugin.title, 'Overlay Auto-Pin');
	assert.ok(plugin.icon && plugin.content);
	await s.timers.flush();
	await s.timers.flush();

	const panel = plugin.content.type(plugin.content.props);
	assert.equal(panel.props.label, 'Overlay Auto-Pin');
	assert.match(panel.props.description, /^Pins Notes to the game/);

	const api = s.sandbox.window.__overlayAutoPin;
	assert.deepEqual([...Object.keys(api)].sort(), ['command', 'run', 'status', 'stop']);
	assert.deepEqual(JSON.parse(JSON.stringify(api.status().settings)), { notes: true, browser: false });
	assert.deepEqual(s.registered.sort(), ['lifetime', 'overlay']);
	assert.equal(s.sandbox.__windowHooks.length, 1);
	assert.ok(s.logs.some((l) => l === '[overlay-autopin] started; auto-pins: Notes'));

	// the real flow through the bundle: overlay opens, Notes gets pinned once
	s.cbs.overlay(1, 230410, true, false);
	await s.timers.advance(3000);
	assert.equal(s.notes.reactClicks.length, 1);
	assert.equal(s.notes.isPinned(), true);
	assert.ok(s.logs.some((l) => l.includes('Notes window is now pinned')));
});

test('a backend failure still starts the plugin with both windows enabled', async () => {
	const code = await bundle();
	const s = makeSandbox(new Error('backend not ready'));
	vm.runInNewContext(code, s.sandbox);
	(s.sandbox.module.exports.default as () => any)();
	await s.timers.flush();
	await s.timers.flush();
	assert.deepEqual(JSON.parse(JSON.stringify(s.sandbox.window.__overlayAutoPin.status().settings)), { notes: true, browser: true });
	assert.ok(s.logs.some((l) => l.startsWith('WARN [overlay-autopin]') && l.includes('backend not ready')));
});

test('reloading the plugin stops the previous instance first (no duplicate hooks)', async () => {
	const code = await bundle();
	const s = makeSandbox();
	vm.runInNewContext(code, s.sandbox);
	const run = s.sandbox.module.exports.default as () => any;
	run();
	await s.timers.flush();
	await s.timers.flush();
	run();
	await s.timers.flush();
	await s.timers.flush();
	assert.deepEqual(s.unregistered.sort(), ['lifetime', 'overlay'], 'old hooks released');
	assert.equal(s.registered.length, 4, 'new instance registered its own');
});

test('a broken Steam environment does not throw out of definePlugin', async () => {
	const code = await bundle();
	const s = makeSandbox();
	s.sandbox.SteamClient = undefined;
	s.sandbox.backend = undefined;
	vm.runInNewContext(code, s.sandbox);
	const plugin = (s.sandbox.module.exports.default as () => any)();
	assert.equal(plugin.title, 'Overlay Auto-Pin');
	await s.timers.advance(5000);
	assert.ok(s.logs.some((l) => l.startsWith('WARN [overlay-autopin]')));
});

test('index.tsx exports remoteCommand, the entry point the backend calls for the CLI', async () => {
	const code = await bundle();
	const s = makeSandbox();
	vm.runInNewContext(code, s.sandbox);
	const exports = s.sandbox.module.exports;
	assert.equal(typeof exports.remoteCommand, 'function');
	// before the plugin started: an error answer, not an exception
	assert.deepEqual(JSON.parse(await exports.remoteCommand('{"cmd":"list"}')), { ok: false, error: 'Overlay Auto-Pin has not started yet' });

	exports.default();
	await s.timers.flush();
	await s.timers.flush();
	s.cbs.overlay(1, 1091500, true);
	const list = JSON.parse(await exports.remoteCommand('{"cmd":"list"}'));
	assert.equal(list.ok, true);
	assert.equal(list.appId, 1091500);
	assert.deepEqual(JSON.parse(JSON.stringify(list.windows)), [{ window: 'notes', pinned: false, pinButton: true }]);

	let answer: string | undefined;
	exports.remoteCommand('{"cmd":"pin","window":"notes"}').then((a: string) => (answer = a));
	await s.timers.flush();
	await s.timers.advance(500);
	assert.equal(JSON.parse(answer!).results[0].pinned, true);
	assert.equal(s.notes.isPinned(), true);
	assert.ok(s.logs.some((l) => l.includes('[remote] pin notes: clicked the pin button')));
	// same entry point from the devtools console
	assert.equal(JSON.parse(await s.sandbox.window.__overlayAutoPin.command('{"cmd":"status"}')).ok, true);
});
