// A manual timer double for the periodic scan. `fireOldest` runs one due callback as the event loop would.
export function manualTimers() {
	let nextId = 1;
	const timers = new Map();
	return {
		setTimer(fn, ms) {
			const timer = { id: nextId++, fn, ms };
			timers.set(timer.id, timer);
			return timer;
		},
		clearTimer(timer) {
			timers.delete(timer?.id);
		},
		count: () => timers.size,
		waits: () => [...timers.values()].map((timer) => timer.ms),
		fireOldest() {
			const timer = timers.values().next().value;
			if (!timer) throw new Error("no timer is waiting");
			timers.delete(timer.id);
			return timer.fn();
		},
	};
}
