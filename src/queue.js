// One job at a time, in order. An issue that is already waiting or running is not queued twice.
// The queue lives in memory: after a restart it is rebuilt from the ledger by reconcile().

import { withRetry } from "./github.js";
import { isFinal, readLedger } from "./ledger.js";

// `halted` says the process is about to be replaced (a checkpoint was restored). A halted queue starts nothing:
// what is waiting stays waiting, and the next process rebuilds the queue from GitHub.
export function createQueue({ process: work, log, halted = () => false }) {
	const waiting = [];
	const known = new Set();
	let running = false;
	let drained = Promise.resolve();
	let release = () => {};

	async function drain() {
		try {
			while (waiting.length > 0 && !halted()) {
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
			if (!running && !halted()) {
				running = true;
				drained = new Promise((resolve) => {
					release = resolve;
				});
				setImmediate(() => void drain());
			}
			return true;
		},
		pending: () => [...known],
		// Resolves when nothing is waiting or running. For tests and shutdown.
		idle: () => (running ? drained : Promise.resolve()),
	};
}

// Start-up: queue every open labelled issue that has no final marker yet. Each lookup is retried
// with backoff on its own. An issue whose ledger still cannot be read is queued anyway, so the
// job (which reads the ledger again before it claims) decides; one bad issue never stops the scan.
export async function reconcile({ github, queue, label, login, log, retry }) {
	const issues = await withRetry(() => github.listOpenLabeledIssues(label), { what: "list open issues", log, ...retry });
	const queued = [];
	let unread = 0;
	for (const issue of issues) {
		let finished = false;
		try {
			const comments = await withRetry(() => github.listComments(issue.number), {
				what: `read comments of issue ${issue.number}`,
				log,
				...retry,
			});
			finished = isFinal(readLedger(comments, { login }));
		} catch (error) {
			unread++;
			log.error("reconcile could not read an issue", { issue: issue.number, error });
		}
		if (finished) continue;
		if (queue.enqueue(issue.number)) queued.push(issue.number);
	}
	log.info("reconciled", { open: issues.length, queued: queued.length, unread });
	return queued;
}
