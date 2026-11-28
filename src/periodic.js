// A periodic scan with one timer outstanding at a time. The next wait starts only after the scan
// finishes, so a process frozen with its Sprite can wake to one late scan, never a burst of them.
export function createPeriodicScan({ scan, intervalMs, log, setTimer = setTimeout, clearTimer = clearTimeout }) {
	if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new Error("createPeriodicScan needs a positive intervalMs");
	let stopped = false;
	let running = false;
	let timer = null;
	let active = Promise.resolve();

	function schedule() {
		timer = setTimer(tick, intervalMs);
		timer?.unref?.();
	}

	async function tick() {
		if (stopped || running) return;
		running = true;
		active = (async () => {
			try {
				await scan();
			} catch (error) {
				log?.error("periodic scan failed", { error });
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
