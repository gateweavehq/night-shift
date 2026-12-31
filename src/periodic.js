// A periodic scan with one timer outstanding at a time. The next wait starts only after the scan
// finishes, so a process frozen with its Sprite can wake to one late scan, never a burst of them.
export function createPeriodicScan({ scan, intervalMs, log, setTimer = setTimeout, clearTimer = clearTimeout }) {
	if (typeof intervalMs !== "number" || !Number.isFinite(intervalMs)) throw new Error("createPeriodicScan needs a numeric intervalMs");
	// Node treats a delay above 2^31-1 ms as 1 ms. Keep such a mistake a daily scan, never a busy loop.
	const waitMs = Math.min(24 * 60 * 60_000, Math.max(60_000, intervalMs));
	let stopped = false;
	let running = false;
	let timer = null;
	let active = Promise.resolve();

	function schedule() {
		// The tick answers with its run, which a test's timer waits for; tick catches what can fail.
		const arm = /** @type {(run: () => unknown, ms: number) => any} */ (setTimer);
		timer = arm(tick, waitMs);
		timer?.unref?.();
	}

	async function tick() {
		if (stopped || running) return;
		running = true;
		active = (async () => {
			try {
				await scan();
			} catch (error) {
				try {
					log?.error("periodic scan failed", { error });
				} catch {
					// A broken logger must not stop the timer chain.
				}
			}
		})();
		try {
			await active;
		} finally {
			running = false;
			if (!stopped) schedule();
		}
	}

	schedule();
	return {
		stop() {
			stopped = true;
			if (timer) clearTimer(timer);
		},
		idle: () => active,
	};
}
