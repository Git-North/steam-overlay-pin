import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Plugin } from 'esbuild';
import { makeTimers } from './helpers';

/**
 * Bundles the real frontend/index.tsx (the Millennium glue) with stand-ins for the two virtual
 * modules the Millennium compiler provides ('millennium' and the JSX runtime), then runs the
 * bundle in a fresh VM with fake Steam globals. This checks the wiring, not Steam itself.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(here, '../frontend/index.tsx');

const STUBS: Record<string, string> = {
	millennium: `
		export const definePlugin = (fn) => fn;
		export const Field = (props) => ({ field: props });
		export const Millennium = { AddWindowCreateHook: (cb) => globalThis.__windowHooks.push(cb) };
		export const ChromeDevToolsProtocol = { send: async () => ({ targetInfos: [] }) };
		export const classMapList = [{ OverlayPinnedView: 'hx9a' }];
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

function makeSandbox() {
	const timers = makeTimers();
	const writes: Array<{ name: string; content: string; append: boolean }> = [];
	const logs: string[] = [];
	const registered: string[] = [];
	const unregistered: string[] = [];
	const reg = (name: string) => () => {
		registered.push(name);
		return { unregister: () => unregistered.push(name) };
	};
	const sandbox: any = {
		console: { log: (...a: any[]) => logs.push(a.join(' ')), warn: (...a: any[]) => logs.push('WARN ' + a.join(' ')), error: () => undefined },
		SteamClient: {
			Overlay: { RegisterForOverlayActivated: reg('overlay'), RegisterForActivateOverlayRequests: reg('request'), GetOverlayBrowserInfo: async () => [] },
			GameSessions: { RegisterForAppLifetimeNotifications: reg('lifetime') },
		},
		backend: {
			write_report: async (name: string, content: string, append: boolean) => {
				writes.push({ name, content, append });
				return `/reports/${name}`;
			},
			probe_info: async () => JSON.stringify({ dir: '/home/me/millennium-overlay-probe', millennium: 'x' }),
		},
		window: {
			setTimeout: (fn: () => void, ms: number) => timers.setTimeout(fn, ms),
			clearTimeout: (h: number) => timers.clearTimeout(h),
			navigator: { userAgent: 'test' },
			eval: () => {
				throw new Error('eval not available in this fake');
			},
		},
		__windowHooks: [] as Array<(ctx: unknown) => void>,
		module: { exports: {} as any },
	};
	sandbox.exports = sandbox.module.exports;
	return { sandbox, timers, writes, logs, registered, unregistered };
}

test('index.tsx wires the probe to Steam, the backend and the settings panel', async () => {
	const code = await bundle();
	const s = makeSandbox();
	vm.runInNewContext(code, s.sandbox);
	const definePluginResult = s.sandbox.module.exports.default as () => any;
	assert.equal(typeof definePluginResult, 'function');

	const plugin = definePluginResult();
	assert.equal(plugin.title, 'Overlay Probe');
	assert.ok(plugin.icon && plugin.content, 'icon and settings content are present');
	const panel = plugin.content.type(plugin.content.props); // render the settings component through the JSX stub
	assert.equal(panel.props.label, 'Overlay Probe (read-only)');
	assert.match(panel.props.description, /millennium-overlay-probe/);

	const api = s.sandbox.window.__overlayProbe;
	assert.deepEqual(Object.keys(api).sort(), ['scan', 'status', 'stop']);

	// let start() and the backend promise settle
	await s.timers.flush();
	await s.timers.flush();

	const names = s.writes.map((w) => w.name);
	assert.ok(names.includes('00-static.json'), 'static report written through backend.write_report');
	assert.ok(names.includes('events.ndjson'));
	assert.equal(s.writes.find((w) => w.name === '00-static.json')!.append, false);
	assert.equal(s.writes.find((w) => w.name === 'events.ndjson')!.append, true);
	JSON.parse(s.writes.find((w) => w.name === '00-static.json')!.content); // valid JSON

	assert.deepEqual(s.registered.sort(), ['lifetime', 'overlay', 'request']);
	assert.equal(s.sandbox.__windowHooks.length, 1, 'window-create hook registered');
	assert.ok(s.logs.some((l) => l.includes('/home/me/millennium-overlay-probe')), 'reports directory is logged');
});

test('reloading the plugin stops the previous instance first (no duplicate hooks)', async () => {
	const code = await bundle();
	const s = makeSandbox();
	vm.runInNewContext(code, s.sandbox);
	const run = s.sandbox.module.exports.default as () => any;

	run();
	await s.timers.flush();
	assert.deepEqual(s.unregistered, []);

	run(); // second load
	await s.timers.flush();
	assert.deepEqual(s.unregistered.sort(), ['lifetime', 'overlay', 'request'], 'old hooks released');
	assert.equal(s.registered.length, 6, 'new instance registered its own');
});

test('the startup scan fires after the delay and writes a scan file', async () => {
	const code = await bundle();
	const s = makeSandbox();
	vm.runInNewContext(code, s.sandbox);
	(s.sandbox.module.exports.default as () => any)();
	await s.timers.flush();
	await s.timers.advance(2000);
	assert.ok(s.writes.some((w) => /^scan-0001-startup\.json$/.test(w.name)));
	const scan = JSON.parse(s.writes.find((w) => w.name === 'scan-0001-startup.json')!.content);
	// the fake has no usable eval; the probe must say so instead of failing
	assert.ok(scan.errors.some((e: string) => e.includes('direct eval')));
});
