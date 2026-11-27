// Turns a changed working copy into a pull request with the Git Data API. There is no git push:
// the GitHub connector only speaks REST. One commit, whose parent is the base SHA.

export class CommitError extends Error {
	constructor(message, { status } = {}) {
		super(message);
		this.name = "CommitError";
		this.status = status;
	}
}

const MODES = new Set(["100644", "100755"]);

function treePath(path) {
	const clean = String(path).replaceAll("\\", "/");
	const parts = clean.split("/");
	if (clean === "" || clean.startsWith("/") || parts.some((part) => part === ".." || part === "" || part.toLowerCase() === ".git")) {
		throw new CommitError(`refusing to commit the path "${path}"`);
	}
	return clean;
}

/**
 * @param {object} input
 * @param {{ call: Function }} input.gateway
 * @param {string} input.repo "owner/name"
 * @param {number} input.issueNumber
 * @param {string} input.baseSha the commit the work started from
 * @param {string} [input.baseTree] that commit's tree SHA; looked up when missing
 * @param {Array<{ path: string, status: string, mode?: string, content: Buffer|string|null }>} input.files from workspace.changedFiles()
 * @param {string} input.title pull request title
 * @param {string} input.body pull request body
 * @param {string} [input.message] commit message
 * @param {string} [input.base] branch the pull request targets
 * @returns {Promise<{ branch: string, commitSha: string, treeSha: string, pullNumber: number, pullUrl: string }>}
 */
export async function commitAndOpenPullRequest({ gateway, repo, issueNumber, baseSha, baseTree, files, title, body, message, base = "main" }) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new CommitError(`repo must look like owner/name, got "${repo}"`);
	if (!Number.isInteger(issueNumber)) throw new CommitError("issueNumber must be an integer");
	if (!baseSha) throw new CommitError("baseSha is required");
	if (!Array.isArray(files) || files.length === 0) throw new CommitError("there are no changed files to commit");

	const root = `/repos/${repo}`;
	const branch = `night-shift/issue-${issueNumber}`;

	async function github(method, path, payload, expected = [200, 201]) {
		const res = await gateway.call("github", method, `${root}${path}`, payload);
		if (!expected.includes(res.status)) {
			const detail = typeof res.data?.message === "string" ? `: ${res.data.message.slice(0, 200)}` : "";
			throw new CommitError(`GitHub ${method} ${path} failed with status ${res.status}${detail}`, { status: res.status });
		}
		return res.data;
	}

	// Validate every path before the first call, so a bad one creates nothing on GitHub.
	const prepared = files.map((file) => {
		const mode = file.mode ?? "100644";
		if (!MODES.has(mode)) throw new CommitError(`unsupported file mode "${mode}"`);
		if (file.status !== "deleted" && file.content == null) throw new CommitError(`"${file.path}" has no content`);
		return { path: treePath(file.path), mode, deleted: file.status === "deleted", content: file.content };
	});

	const treeSha = baseTree ?? (await github("GET", `/git/commits/${baseSha}`)).tree.sha;

	const entries = [];
	for (const file of prepared) {
		if (file.deleted) {
			entries.push({ path: file.path, mode: file.mode, type: "blob", sha: null });
			continue;
		}
		const data = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content);
		// Base64 keeps binary files whole.
		const blob = await github("POST", "/git/blobs", { content: data.toString("base64"), encoding: "base64" });
		entries.push({ path: file.path, mode: file.mode, type: "blob", sha: blob.sha });
	}

	const tree = await github("POST", "/git/trees", { base_tree: treeSha, tree: entries });
	const commit = await github("POST", "/git/commits", {
		message: message ?? `Night Shift: ${title}\n\nFor issue #${issueNumber}.`,
		tree: tree.sha,
		parents: [baseSha],
	});

	// A restore can end a run after the branch exists, so a second run must not fail on it.
	const ref = await gateway.call("github", "POST", `${root}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
	if (ref.status === 422) {
		await github("PATCH", `/git/refs/heads/${branch}`, { sha: commit.sha, force: true });
	} else if (ref.status !== 201 && ref.status !== 200) {
		throw new CommitError(`GitHub POST /git/refs failed with status ${ref.status}`, { status: ref.status });
	}

	const pull = await gateway.call("github", "POST", `${root}/pulls`, { title, head: branch, base, body });
	if (pull.status === 201 || pull.status === 200) {
		return { branch, commitSha: commit.sha, treeSha: tree.sha, pullNumber: pull.data.number, pullUrl: pull.data.html_url };
	}
	if (pull.status === 422) {
		// The pull request for this branch is already open: the branch now holds the new commit, so update the text.
		const owner = repo.split("/")[0];
		const open = await github("GET", `/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open`);
		if (Array.isArray(open) && open.length > 0) {
			const existing = await github("PATCH", `/pulls/${open[0].number}`, { title, body });
			return { branch, commitSha: commit.sha, treeSha: tree.sha, pullNumber: existing.number, pullUrl: existing.html_url };
		}
	}
	throw new CommitError(`GitHub POST /pulls failed with status ${pull.status}`, { status: pull.status });
}
