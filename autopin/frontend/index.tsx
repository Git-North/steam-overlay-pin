import { Field, Millennium, classMapList, definePlugin } from 'millennium';
import { LOG_PREFIX, createAutoPin, errText } from './autopin';
import type { AutoPin } from './autopin';
import { createRemote } from './remote';
import type { Remote } from './remote';

const PinIcon = () => (
	<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" style={{ marginRight: '5px' }}>
		<path d="M10.5 1.5l4 4-1.4 1.4-.7-.7-2.6 2.6.3 3.1-1.4 1.4-2.5-2.5L2.5 14.5 1.5 13.5l3.7-3.7-2.5-2.5 1.4-1.4 3.1.3 2.6-2.6-.7-.7z" />
	</svg>
);

let current: AutoPin | undefined;
let remote: Remote | undefined;

/**
 * Called by the Lua backend (millennium.call_frontend_method) for each overlay-pin CLI request.
 * Takes and returns one JSON object as a string. Named exports of this module land on PLUGIN_LIST[plugin].
 */
export async function remoteCommand(line: string): Promise<string> {
	if (!remote) return JSON.stringify({ ok: false, error: 'Overlay Auto-Pin has not started yet' });
	return remote.command(String(line));
}

const SettingsContent = () => {
	let which = 'Notes and the web browser';
	try {
		const s = current?.status().settings;
		if (s) which = [s.notes && 'Notes', s.browser && 'the web browser'].filter(Boolean).join(' and ') || 'nothing (all disabled)';
	} catch {
		/* keep the default text */
	}
	return (
		<Field
			label="Overlay Auto-Pin"
			description={`Pins ${which} to the game when the in-game overlay (Shift+Tab) is open, once per window. If you unpin a window it stays unpinned until the game restarts or the window is closed and reopened. Change the windows in backend/autopin_settings.lua and rebuild.`}
		/>
	);
};

export default definePlugin(() => {
	try {
		// If the plugin is reloaded in place, stop the previous instance so hooks are not registered twice.
		try {
			(window as any).__overlayAutoPin?.stop?.();
		} catch {
			/* nothing to stop */
		}

		const autopin = createAutoPin({
			steamClient: SteamClient,
			win: window,
			addWindowCreateHook: Millennium.AddWindowCreateHook ? (cb) => Millennium.AddWindowCreateHook?.(cb) : undefined,
			getClassModules: () => classMapList,
			loadSettings: () => backend.get_settings(),
			timers: {
				setTimeout: (fn, ms) => window.setTimeout(fn, ms),
				clearTimeout: (handle) => window.clearTimeout(handle as number),
			},
			now: () => Date.now(),
			console,
		});
		current = autopin;

		try {
			remote?.stop();
		} catch {
			/* nothing to stop */
		}
		remote = createRemote({
			steamClient: SteamClient,
			win: window,
			autopin,
			getClassModules: () => classMapList,
			timers: {
				setTimeout: (fn, ms) => window.setTimeout(fn, ms),
				clearTimeout: (handle) => window.clearTimeout(handle as number),
			},
			now: () => Date.now(),
			log: (...a) => console.log(LOG_PREFIX, '[remote]', ...a),
		});

		// From Steam's devtools: __overlayAutoPin.status(), __overlayAutoPin.run(), __overlayAutoPin.stop()
		// and __overlayAutoPin.command('{"cmd":"list"}'), the same entry point the CLI uses
		const r = remote;
		(window as any).__overlayAutoPin = {
			status: autopin.status,
			run: autopin.run,
			command: (line: string) => r.command(line),
			stop: () => {
				r.stop();
				autopin.stop();
			},
		};

		autopin.start().catch((e) => console.warn(LOG_PREFIX, 'start failed:', errText(e)));
	} catch (e) {
		try {
			console.warn(LOG_PREFIX, 'could not start:', errText(e));
		} catch {
			/* nothing else to do */
		}
	}

	return {
		title: 'Overlay Auto-Pin',
		icon: <PinIcon />,
		content: <SettingsContent />,
	};
});
