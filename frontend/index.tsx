import { ChromeDevToolsProtocol, Field, Millennium, classMapList, definePlugin } from 'millennium';
import { createProbe } from './probe/probe';

const ProbeIcon = () => (
	<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" style={{ marginRight: '5px' }}>
		<path d="M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zm0 2.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zM8 13a5 5 0 0 1-4-2c0-1.3 2.6-2 4-2s4 .7 4 2a5 5 0 0 1-4 2z" />
	</svg>
);

const SettingsContent = () => (
	<Field
		label="Overlay Probe (read-only)"
		description="Saves reports to ~/millennium-overlay-probe (USERPROFILE on Windows). In a game: press Shift+Tab, open Notes or the web browser, pin one, close the overlay, then open it again."
	/>
);

export default definePlugin(() => {
	// If the plugin is reloaded in place, stop the previous instance so hooks are not registered twice.
	try {
		(window as any).__overlayProbe?.stop?.();
	} catch {
		/* nothing to stop */
	}

	const probe = createProbe({
		steamClient: SteamClient,
		win: window,
		cdp: ChromeDevToolsProtocol,
		addWindowCreateHook: Millennium.AddWindowCreateHook ? (cb) => Millennium.AddWindowCreateHook?.(cb) : undefined,
		getClassModules: () => classMapList,
		write: (name, content, append) => backend.write_report(name, content, !!append),
		timers: {
			setTimeout: (fn, ms) => window.setTimeout(fn, ms),
			clearTimeout: (handle) => window.clearTimeout(handle as number),
		},
		now: () => Date.now(),
		console,
	});

	// Handy from Steam's devtools: __overlayProbe.scan("my label"), __overlayProbe.status()
	(window as any).__overlayProbe = { scan: probe.scan, status: probe.status, stop: probe.stop };

	backend
		.probe_info()
		.then((info) => console.log('[overlay-probe] reports are written to', JSON.parse(info).dir))
		.catch((e) => console.warn('[overlay-probe] probe_info failed', e));

	void probe.start();

	return {
		title: 'Overlay Probe',
		icon: <ProbeIcon />,
		content: <SettingsContent />,
	};
});
