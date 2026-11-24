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
				let nextId2: number | undefined;
				let nextAt = Infinity;
				for (const [id, t] of queue) {
					if (t.at <= target && t.at < nextAt) {
						nextAt = t.at;
						nextId2 = id;
					}
				}
				if (nextId2 === undefined) break;
				const t = queue.get(nextId2)!;
				queue.delete(nextId2);
				now = t.at;
				t.fn();
				for (let i = 0; i < 6; i++) await flush();
			}
			now = target;
			for (let i = 0; i < 6; i++) await flush();
		},
		flush,
	};
}

/** A page that looks like an overlay window: a pin button inside a known (hashed) class. */
export function makeOverlayWindow(url = 'https://steamloopback.host/routes/overlay') {
	const dom = new JSDOM(
		`<!doctype html><html class="root"><head><title>Overlay</title></head>
		<body class="ui">
		  <div class="hx9a" id="overlay-root">
		    <div class="chrome1">
		      <button class="pinbtn" aria-label="Pin window">Pin</button>
		      <button class="closebtn" aria-label="Close">x</button>
		    </div>
		    <section class="content"><span>secret note text</span></section>
		  </div>
		</body></html>`,
		{ url, runScripts: 'outside-only', pretendToBeVisual: true },
	);
	const { document } = dom.window;
	const pin = document.querySelector('.pinbtn') as any;
	pin['__reactProps$abc'] = { onClick() {}, className: 'pinbtn', children: 'Pin', 'aria-label': 'Pin window' };
	pin['__reactFiber$abc'] = {
		type: 'button',
		return: { type: { displayName: 'PinButton' }, return: { type: function OverlayWindowChrome() {}, return: null } },
	};
	pin.getBoundingClientRect = () => ({ left: 10, top: 20, width: 24, height: 24 });
	return dom;
}

export interface FakeTarget {
	targetId: string;
	type: string;
	title: string;
	url: string;
	attached?: boolean;
}

/** A fake Chrome DevTools Protocol endpoint. Runtime.evaluate really runs the expression inside a jsdom page. */
export function makeFakeCdp(targets: FakeTarget[], windows: Record<string, JSDOM>) {
	const calls: Array<{ method: string; params?: any; sessionId?: string }> = [];
	const sessions = new Map<string, string>();
	const api = {
		calls,
		failOn: new Set<string>(),
		async send(method: string, params?: any, sessionId?: string): Promise<any> {
			calls.push({ method, params, sessionId });
			if (api.failOn.has(method)) throw new Error(`fake CDP: ${method} failed`);
			switch (method) {
				case 'Target.getTargets':
					return { targetInfos: targets.map((t) => ({ attached: false, ...t })) };
				case 'Target.attachToTarget': {
					const id = `S-${params.targetId}`;
					sessions.set(id, params.targetId);
					return { sessionId: id };
				}
				case 'Runtime.evaluate': {
					const targetId = sessions.get(sessionId as string);
					const dom = targetId ? windows[targetId] : undefined;
					if (!dom) return { exceptionDetails: { text: 'no such session' } };
					try {
						const value = (dom.window as any).eval(params.expression);
						return { result: { type: 'object', value: JSON.parse(JSON.stringify(value)) } };
					} catch (e: any) {
						return { exceptionDetails: { text: String(e?.message ?? e) } };
					}
				}
				case 'Target.detachFromTarget':
					sessions.delete(sessionId as string);
					return {};
				default:
					throw new Error(`fake CDP: unexpected method ${method}`);
			}
		},
	};
	return api;
}
