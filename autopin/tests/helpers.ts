import { JSDOM } from 'jsdom';

/** Manual timers: nothing fires until the test advances the clock. */
export function makeTimers() {
	let now = 0;
	let nextId = 0;
	const queue = new Map<number, { fn: () => void; at: number }>();
	const flush = () => new Promise<void>((r) => setImmediate(r));
	return {
		setTimeout(fn: () => void, ms: number) {
			const id = ++nextId;
			queue.set(id, { fn, at: now + ms });
			return id;
		},
		clearTimeout(handle: unknown) {
			queue.delete(handle as number);
		},
		pending: () => queue.size,
		clock: () => now,
		/** advance the clock, firing due timers in order and letting async work settle after each */
		async advance(ms: number) {
			const target = now + ms;
			for (;;) {
				let id: number | undefined;
				let at = Infinity;
				for (const [k, t] of queue) {
					if (t.at <= target && t.at < at) {
						at = t.at;
						id = k;
					}
				}
				if (id === undefined) break;
				const t = queue.get(id)!;
				queue.delete(id);
				now = t.at;
				t.fn();
				for (let i = 0; i < 4; i++) await flush();
			}
			now = target;
			for (let i = 0; i < 4; i++) await flush();
		},
		flush,
	};
}

/** Hashed class names of a pretend Steam build, as Millennium's class map would list them. */
export const TOKENS = {
	PinWindowButton: 'pinBtnH4sh',
	Pinned: 'pinnedH4sh',
	PinnedViewURLBar: 'urlBarH4sh',
	OverlayBrowserContainer: 'browserH4sh',
};

export const CLASS_MAP = [
	{ Pinned: 'decoyPinned', Header: 'hdrH4sh' }, // another module that also has a "Pinned" class
	{ PinWindowButton: TOKENS.PinWindowButton, Pinned: TOKENS.Pinned, CloseButton: 'closeH4sh' },
	{ PinnedViewURLBar: TOKENS.PinnedViewURLBar, OverlayBrowserContainer: TOKENS.OverlayBrowserContainer },
];

export interface PopupOptions {
	kind: 'notes' | 'browser' | 'other';
	pinned?: boolean;
	/** hide the title-bar actions, as Steam does while the overlay is closed */
	hidden?: boolean;
	/** class names for the pin button / pinned state (default: the class-map tokens) */
	pinButtonClass?: string;
	pinnedClass?: string;
	browserClass?: string;
	/** what the React handler does when clicked (default: toggles the pinned class, like Steam) */
	onClick?: (button: HTMLElement) => void;
	/** Browser only: render the CSS-module container/URL bar instead of the plain OverlayBrowser_Browser class. */
	legacyBrowserMarkup?: boolean;
}

/**
 * A Steam overlay popup page. The pin button has no DOM listener of its own: like React 17+, a single listener
 * on the root container finds the clicked element's __reactProps$ and calls its onClick. A click only reaches
 * React if it bubbles from the button, which is what the auto-pinner has to get right.
 */
export function makePopupWindow(o: PopupOptions) {
	const pinBtn = o.pinButtonClass ?? TOKENS.PinWindowButton;
	const pinned = o.pinnedClass ?? TOKENS.Pinned;
	const browser = o.browserClass ?? TOKENS.PinnedViewURLBar;
	// what real Steam renders while the overlay is open: the marker class sits on div.PopupFullWindow
	const fullClass =
		o.kind === 'notes'
			? 'PopupFullWindow GameNotes'
			: o.kind === 'browser' && !o.legacyBrowserMarkup
				? 'PopupFullWindow OverlayBrowser_Browser'
				: 'PopupFullWindow';
	const dom = new JSDOM(
		`<!doctype html><html><head><title>popup</title></head><body>
		<div id="root"><div class="${fullClass}">
		  <div class="TitleBar"><div class="title-bar-actions"${o.hidden ? ' style="display:none"' : ''}>
		    <div class="title-area-icon ${pinBtn}${o.pinned ? ' ' + pinned : ''}" title="Pin window to game"></div>
		    <div class="title-area-icon closeH4sh" title="Close"></div>
		  </div></div>
		  ${o.kind === 'browser' && o.legacyBrowserMarkup ? `<div class="${TOKENS.OverlayBrowserContainer}"><div class="${browser}"></div></div>` : ''}
		  <section class="content">user content</section>
		</div></div></body></html>`,
		{ url: 'https://steamloopback.host/index.html', pretendToBeVisual: true },
	);
	const doc = dom.window.document;
	const button = doc.querySelector('.title-area-icon') as any;
	button.getBoundingClientRect = () => ({ left: 0, top: 0, right: 24, bottom: 24, width: 24, height: 24 });
	const reactClicks: number[] = [];
	const onClick = o.onClick ?? ((b: HTMLElement) => b.classList.toggle(pinned));
	button['__reactProps$test'] = {
		className: button.className,
		onClick: () => {
			reactClicks.push(Date.now());
			onClick(button);
		},
	};
	// React's delegated listener on the root container
	doc.getElementById('root')!.addEventListener('click', (ev) => {
		for (let el = ev.target as any; el && el !== ev.currentTarget; el = el.parentElement) {
			const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
			if (key && typeof el[key].onClick === 'function') {
				el[key].onClick(ev);
				return;
			}
		}
	});
	return {
		dom,
		window: dom.window as any,
		button,
		reactClicks,
		isPinned: () => button.classList.contains(pinned),
		/** the user clicks the pin button themselves */
		userClick: () => button.click(),
		setHidden: (hidden: boolean) => {
			(doc.querySelector('.title-bar-actions') as HTMLElement).style.display = hidden ? 'none' : '';
		},
	};
}

export type FakePopupWindow = ReturnType<typeof makePopupWindow>;

/** SharedJSContext stand-in whose g_PopupManager.GetPopups() returns an iterator, as in Steam. */
export function makeShared(popups: Map<string, any>) {
	const dom = new JSDOM('<!doctype html><title>SharedJSContext</title>', { url: 'https://steamloopback.host/index.html' });
	const win = dom.window as any;
	win.g_PopupManager = { GetPopups: () => popups.values() };
	return win;
}

/** A fake SteamClient that records registrations and lets the test fire the callbacks. */
export function makeSteamClient() {
	const cbs: Record<string, (...a: any[]) => void> = {};
	const unregistered: string[] = [];
	const reg = (name: string) => (cb: (...a: any[]) => void) => {
		cbs[name] = cb;
		return { unregister: () => unregistered.push(name) };
	};
	return {
		cbs,
		unregistered,
		steamClient: {
			Overlay: { RegisterForOverlayActivated: reg('overlay') },
			GameSessions: { RegisterForAppLifetimeNotifications: reg('lifetime') },
		},
		overlay: (active: boolean, appId = 230410) => cbs.overlay?.(1234, appId, active, false),
		lifetime: (running: boolean, appId = 230410) => cbs.lifetime?.({ unAppID: appId, nInstanceID: 1, bRunning: running }),
	};
}

export function makeConsole() {
	const lines: string[] = [];
	return {
		lines,
		console: {
			log: (...a: any[]) => lines.push(a.join(' ')),
			warn: (...a: any[]) => lines.push('WARN ' + a.join(' ')),
		},
	};
}
