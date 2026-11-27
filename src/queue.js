// One job at a time, in order. An issue that is already waiting or running is not queued twice.
// The queue lives in memory: after a restart it is rebuilt from the ledger by reconcile().

import { isFinal, readLedger } from "./ledger.js";

export function createQueue({ process: work, log }) {
	const waiting = [];
	const known = new Set();
	let running = false;
	let drained = Promise.resolve();
	let release = () => {};

	async function drain() {
		try {
			while (waiting.length > 0) {
				const number = waiting.shift();
				try {
					await work(number);
				} catch (error) {
					log.error("issue failed", { issue: number, error });
				}
				known.delete(number);
			}
		} finally {
			running = false;
			release();
		}
	}

	return {
		// Returns false when the issue is already queued. Never blocks the caller.
		enqueue(number) {
			if (known.has(number)) return false;
			known.add(number);
			waiting.push(number);
			if (!running) {
				running = true;
				drained = new Promise((resolve) => {
					release = resolve;
				});
				setImmediate(drain);
			}
			return true;
		},
		pending: () => [...known],
		// Resolves when nothing is waiting or running. For tests and shutdown.
		idle: () => (running ? drained : Promise.resolve()),
	};
}

// Start-up: queue every open labelled issue that has no final marker yet.
export async function reconcile({ github, queue, label, login, log }) {
	const issues = await github.listOpenLabeledIssues(label);
	const queued = [];
	for (const issue of issues) {
		const entries = readLedger(await github.listComments(issue.number), { login });
		if (isFinal(entries)) continue;
		if (queue.enqueue(issue.number)) queued.push(issue.number);
	}
	log.info("reconciled", { open: issues.length, queued: queued.length });
	return queued;
}
