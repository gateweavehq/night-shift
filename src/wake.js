// Keeps the Sprite awake from a webhook to the end of the work it starts. A Sprite sleeps within about a
// second once no inbound request is open, and outbound requests do not keep it awake, so the task must be
// registered before the webhook is answered. The runner's own heartbeat starts later, after GitHub reads.

const noop = () => {};

/**
 * Counted holds on one Sprite task: it starts on the first hold, is refreshed while any hold is open and
 * ends when the last one is released. A hold never fails: the work goes on without the task if it must.
 * @param {object} options
 * @param {object} options.spriteEnv the adapter from src/sprite.js (or a fake)
 * @param {object} options.log
 * @param {string} [options.name] the task name
 * @param {string} [options.expire] how long the task holds the Sprite without a refresh
 * @param {number} [options.everyMs] how often an open hold refreshes the task
 * @param {() => boolean} [options.halted] true once a restore returned: the task is then left to expire
 */
export function createWake({ spriteEnv, log, name = "night-shift-wake", expire = "5m", everyMs = 60_000, halted = () => false }) {
	let holds = 0;
	let active = false;
	let timer = null;
	// Start and end run one after the other, so a hold taken while the last release ends the task starts it again.
	let chain = Promise.resolve();

	function refresh() {
		return Promise.resolve()
			.then(() => spriteEnv.task.refresh(name, expire))
			.catch((error) => log.warn("keep-awake refresh failed", { task: name, error }));
	}

	async function begin() {
		if (active) return;
		try {
			await spriteEnv.task.start(name, expire);
			active = true;
		} catch (startError) {
			// A task left by the previous process (a restore keeps it) cannot be started again, but it can be refreshed.
			try {
				await spriteEnv.task.refresh(name, expire);
				active = true;
			} catch (error) {
				log.warn("keep-awake task could not start; the work goes on without it", { task: name, error, startError });
				return;
			}
		}
		timer = setInterval(() => void refresh(), everyMs);
		timer.unref?.();
	}

	async function finish() {
		if (holds > 0 || !active) return;
		clearInterval(timer);
		timer = null;
		active = false;
		// The restart comes about a second after a restore returns. The task stays until it expires, so the Sprite stays
		// awake through the restart and the next process can reconcile.
		if (halted()) return;
		try {
			await spriteEnv.task.end(name);
		} catch (error) {
			log.warn("keep-awake task could not end", { task: name, error });
		}
	}

	function queue(step) {
		chain = chain.then(step).catch(noop);
		return chain;
	}

	return {
		// Resolves once the task is registered (or could not be), with a release() that is safe to call twice.
		// release() returns a promise that settles once the task has ended, for tests.
		async hold() {
			holds += 1;
			await queue(begin);
			let released = false;
			return function release() {
				if (released) return chain;
				released = true;
				holds -= 1;
				return holds === 0 ? queue(finish) : chain;
			};
		},
	};
}
