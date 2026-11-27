// The few GitHub calls this slice needs, all through the gateway: issues and comments.

const PER_PAGE = 100;
// A guard against a server that never ends a list. Reaching it is an error, never a short list:
// a ledger decision made on part of the comments could claim twice or queue a finished issue.
const MAX_PAGES = 10_000;

export const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];

// A failure worth another try: no status at all (network, timeout), a server error, a request
// timeout or a rate limit. Other 4xx answers will not change by waiting.
export function isTransient(error) {
	const status = error?.status;
	if (status === undefined) return true;
	return status >= 500 || status === 408 || status === 429;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Runs fn, and on a transient failure waits and runs it again, once per entry of delays.
// fn gets the attempt number (1 first), so a caller can re-read state before it retries.
export async function withRetry(fn, { delays = RETRY_DELAYS_MS, sleep = wait, log, what = "call" } = {}) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await fn(attempt);
		} catch (error) {
			if (!isTransient(error) || attempt > delays.length) throw error;
			log?.warn("retrying after a failure", { what, attempt, waitMs: delays[attempt - 1], error });
			await sleep(delays[attempt - 1]);
		}
	}
}

export function createGithub({ gateway, repo, perPage = PER_PAGE }) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo))) throw new Error('repo must look like "owner/name"');

	async function request(method, path, body) {
		const res = await gateway.call("github", method, path, body);
		if (res.status < 200 || res.status >= 300) {
			const error = new Error(`GitHub ${method} ${path} failed with status ${res.status}`);
			error.status = res.status;
			throw error;
		}
		return res.data;
	}

	// Reads every page. A page shorter than perPage is the last one. Items are de-duplicated by
	// key, because a list that changes while it is read can show the same item on two pages.
	async function paged(path, keyOf) {
		const items = new Map();
		const joiner = path.includes("?") ? "&" : "?";
		for (let page = 1; page <= MAX_PAGES; page++) {
			const data = await request("GET", `${path}${joiner}per_page=${perPage}&page=${page}`);
			if (!Array.isArray(data)) throw new Error(`GitHub GET ${path} did not return a list`);
			for (const item of data) items.set(keyOf(item) ?? items.size, item);
			if (data.length < perPage) return [...items.values()];
		}
		throw new Error(`GitHub GET ${path} has more than ${MAX_PAGES} pages`);
	}

	return {
		// The issues endpoint also lists pull requests; those are not work for the agent.
		async listOpenLabeledIssues(label) {
			const issues = await paged(`/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}`, (i) => i?.number);
			return issues.filter((issue) => !issue.pull_request);
		},
		// A signed webhook body is only a hint. These two reads are how a decision is checked against GitHub.
		getIssue: (number) => request("GET", `/repos/${repo}/issues/${number}`),
		getComment: (id) => request("GET", `/repos/${repo}/issues/comments/${id}`),
		listComments: (number) => paged(`/repos/${repo}/issues/${number}/comments`, (c) => c?.id),
		createComment: (number, body) => request("POST", `/repos/${repo}/issues/${number}/comments`, { body }),
	};
}
