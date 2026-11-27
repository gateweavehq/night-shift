// The few GitHub calls this slice needs, all through the gateway: issues and comments.

const PER_PAGE = 100;
const MAX_PAGES = 20;

export function createGithub({ gateway, repo }) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo))) throw new Error('repo must look like "owner/name"');

	async function request(method, path, body) {
		const res = await gateway.call("github", method, path, body);
		if (res.status < 200 || res.status >= 300) throw new Error(`GitHub ${method} ${path} failed with status ${res.status}`);
		return res.data;
	}

	async function paged(path) {
		const items = [];
		const joiner = path.includes("?") ? "&" : "?";
		for (let page = 1; page <= MAX_PAGES; page++) {
			const data = await request("GET", `${path}${joiner}per_page=${PER_PAGE}&page=${page}`);
			if (!Array.isArray(data)) throw new Error(`GitHub GET ${path} did not return a list`);
			items.push(...data);
			if (data.length < PER_PAGE) break;
		}
		return items;
	}

	return {
		// The issues endpoint also lists pull requests; those are not work for the agent.
		async listOpenLabeledIssues(label) {
			const issues = await paged(`/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}`);
			return issues.filter((issue) => !issue.pull_request);
		},
		listComments: (number) => paged(`/repos/${repo}/issues/${number}/comments`),
		createComment: (number, body) => request("POST", `/repos/${repo}/issues/${number}/comments`, { body }),
	};
}
