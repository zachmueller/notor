/**
 * Global test setup (vitest `setupFiles`).
 *
 * Plugin code calls `window.setTimeout()` and friends (Obsidian's popout-safe
 * form). Node-environment tests have no `window`, so give them a minimal one: an
 * EventTarget (so `window.addEventListener` works and simply never fires) whose
 * timer methods forward to the globals at call time, which keeps
 * `vi.useFakeTimers()` working. jsdom tests already have a real `window` and are
 * left alone.
 */
if (typeof window === "undefined") {
	const shim = Object.assign(new EventTarget(), {
		setTimeout: (handler: () => void, ms?: number, ...args: unknown[]) => globalThis.setTimeout(handler, ms, ...args),
		clearTimeout: (id?: Parameters<typeof clearTimeout>[0]) => globalThis.clearTimeout(id),
		setInterval: (handler: () => void, ms?: number, ...args: unknown[]) => globalThis.setInterval(handler, ms, ...args),
		clearInterval: (id?: Parameters<typeof clearInterval>[0]) => globalThis.clearInterval(id),
	});
	(globalThis as { window?: unknown }).window = shim;
}
