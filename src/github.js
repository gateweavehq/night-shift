// The few GitHub calls this slice needs, all through the gateway: issues and comments.

const PER_PAGE = 100;
// A guard against a server that never ends a list. A forward read errors at it; a backward read keeps
// its newest partial answer and warns, because the caller may still find the recent save it needs.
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

export function createGithub({ gateway, repo, perPage = PER_PAGE, maxPages = MAX_PAGES, log } = {}) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo))) throw new Error('repo must look like "owner/name"');

	async function requestFull(method, path, body) {
		const res = await gateway.call("github", method, path, body);
		if (res.status < 200 || res.status >= 300) {
			const error = new Error(`GitHub ${method} ${path} failed with status ${res.status}`);
			error.status = res.status;
			throw error;
		}
		return res;
	}

	async function request(method, path, body) {
		return (await requestFull(method, path, body)).data;
	}

	// Reads every page. A page shorter than perPage is the last one. Items are de-duplicated by
	// key, because a list that changes while it is read can show the same item on two pages.
	async function paged(path, keyOf) {
		const items = new Map();
		const joiner = path.includes("?") ? "&" : "?";
		for (let page = 1; page <= maxPages; page++) {
			const data = await request("GET", `${path}${joiner}per_page=${perPage}&page=${page}`);
			if (!Array.isArray(data)) throw new Error(`GitHub GET ${path} did not return a list`);
			for (const item of data) items.set(keyOf(item) ?? items.size, item);
			if (data.length < perPage) return [...items.values()];
		}
		throw new Error(`GitHub GET ${path} has more than ${maxPages} pages`);
	}

	// The page number a Link header gives for a relation (`last`, `prev`), or null. Only the number is used: the
	// request is built again from our own path.
	function pageOf(headers, rel) {
		const link = String(headers?.link ?? headers?.Link ?? "");
		for (const part of link.split(",")) {
			const found = /<([^>]*)>\s*;\s*rel="([^"]+)"/.exec(part);
			if (found && found[2] === rel) {
				const page = Number(new URL(found[1], "https://api.github.invalid").searchParams.get("page"));
				if (Number.isInteger(page) && page >= 1) return page;
			}
		}
		return null;
	}

	// Reads a list from its last page backwards (Link `last`, then `prev`). The newest items come first, which is where
	// an answer is. A comment deleted between two page reads shifts later items toward the pages not read yet, so
	// the worst it does is show an item twice. It never hides one, which reading forwards would. Items are
	// de-duplicated by key and returned oldest first. `onPage(items)` sees each page as it comes and returns true to
	// stop: the caller knows how far back it needs to go.
	async function pagedBackwards(path, keyOf, onPage) {
		const joiner = path.includes("?") ? "&" : "?";
		const at = (page) => `${path}${joiner}per_page=${perPage}&page=${page}`;
		const items = new Map();
		let page = 1;
		let res = await requestFull("GET", at(1));
		const last = pageOf(res.headers, "last");
		if (last !== null && last > 1) {
			page = last;
			res = await requestFull("GET", at(page));
		} else if (last === null) {
			// A Link header without `last`: follow `next` to the end, and read back from there. A proxy that drops
			// Link altogether gets the same end from the first short or empty page.
			let ended = false;
			for (let reads = 0; reads < maxPages; reads++) {
				if (!Array.isArray(res.data)) throw new Error(`GitHub GET ${path} did not return a list`);
				const next = pageOf(res.headers, "next");
				if (next !== null && next > page) {
					page = next;
					res = await requestFull("GET", at(page));
					continue;
				}
				if (res.data.length < perPage) {
					ended = true;
					break;
				}
				page += 1;
				res = await requestFull("GET", at(page));
				if (Array.isArray(res.data) && res.data.length === 0) {
					ended = true;
					break;
				}
			}
			if (!ended) throw new Error(`GitHub GET ${path} has more than ${maxPages} pages`);
		}
		let complete = false;
		for (let reads = 0; reads < maxPages; reads++) {
			if (!Array.isArray(res.data)) throw new Error(`GitHub GET ${path} did not return a list`);
			// The list got shorter since the first read: the page is past the end, so the one before it is the last.
			if (res.data.length === 0 && page > 1) {
				page -= 1;
				res = await requestFull("GET", at(page));
				continue;
			}
			for (const item of res.data) items.set(keyOf(item) ?? items.size, item);
			if (onPage?.(res.data) === true) {
				complete = true;
				break;
			}
			const prev = pageOf(res.headers, "prev") ?? (page > 1 ? page - 1 : null);
			if (prev === null) {
				complete = true;
				break;
			}
			page = prev;
			res = await requestFull("GET", at(page));
		}
		if (!complete) log?.warn("GitHub list scan reached its page cap", { path, maxPages });
		return [...items.values()].sort((a, b) => (a?.id ?? 0) - (b?.id ?? 0));
	}

	return {
		// The issues endpoint also lists pull requests; those are not work for the agent.
		async listOpenLabeledIssues(label) {
			const issues = await paged(`/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}`, (i) => i?.number);
			return issues.filter((issue) => !issue.pull_request);
		},
		// A signed webhook body is only a hint. This read is how a claim is checked against GitHub.
		getIssue: (number) => request("GET", `/repos/${repo}/issues/${number}`),
		// `since` (an ISO time) lists only comments updated at or after it, so a short window is read instead of the whole thread.
		// The read goes backwards even without a caller stopping it: a deletion during a multi-page window can duplicate a
		// comment, which de-duplication absorbs, but cannot move the retry's save onto a page that was already read.
		listComments: (number, { since } = {}) =>
			pagedBackwards(`/repos/${repo}/issues/${number}/comments${since ? `?since=${encodeURIComponent(since)}` : ""}`, (c) => c?.id),
		// Newest page first; see pagedBackwards.
		listCommentsBackwards: (number, onPage) => pagedBackwards(`/repos/${repo}/issues/${number}/comments`, (c) => c?.id, onPage),
		createComment: (number, body) => request("POST", `/repos/${repo}/issues/${number}/comments`, { body }),
	};
}
