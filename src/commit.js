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

// Git on Windows and macOS also reaches .git through a trailing dot or space and through GIT~1.
function isGitName(part) {
	const name = part.toLowerCase().replace(/[. ]+$/, "");
	return name === ".git" || /^git~\d+$/.test(name);
}

/**
 * The path exactly as Git spells it. A backslash is a legal character in a Linux file name, so it
 * stays one. What the Git Data API cannot represent is refused here, before anything is uploaded.
 */
function treePath(path) {
	const name = typeof path === "string" ? path : "";
	const parts = name.split("/");
	const bad =
		name === "" ||
		name.includes("\0") ||
		!name.isWellFormed() ||
		parts.some((part) => part === "" || part === "." || part === ".." || isGitName(part));
	if (bad) throw new CommitError(`refusing to commit the path ${JSON.stringify(path)}`);
	return name;
}

function describe(res) {
	const message = typeof res.data?.message === "string" ? res.data.message : "";
	const errors = Array.isArray(res.data?.errors)
		? res.data.errors.map((error) => (typeof error === "string" ? error : (error?.message ?? error?.code ?? ""))).filter(Boolean)
		: [];
	const text = [message, ...errors].join("; ").slice(0, 300);
	return text ? `: ${text}` : "";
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
			throw new CommitError(`GitHub ${method} ${path} failed with status ${res.status}${describe(res)}`, { status: res.status });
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

	if (new Set(prepared.map((file) => file.path)).size !== prepared.length) throw new CommitError("the same path is listed twice");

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

	// A restore can end a run after the branch exists, so a second run must not fail on it. A 422 only
	// means "refused": it is a reused branch only when the branch exists and is ours.
	const owner = repo.split("/")[0];
	const listOpen = async () => {
		const open = await github("GET", `/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open`);
		return Array.isArray(open) ? open : [];
	};
	// The exact head and base: a pull request from a fork, or into another branch, is not ours to edit.
	const isOurs = (pull) => pull?.head?.ref === branch && pull.head.repo?.full_name?.toLowerCase() === repo.toLowerCase() && pull.base?.ref === base;

	const ref = await gateway.call("github", "POST", `${root}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
	if (ref.status === 422) {
		const current = await github("GET", `/git/ref/heads/${branch}`, undefined, [200]).catch((error) => {
			if (error.status === 404) throw new CommitError(`GitHub refused to create the branch ${branch}, and it does not exist${describe(ref)}`, { status: 422 });
			throw error;
		});
		const headSha = current?.object?.type === "commit" ? current.object.sha : undefined;
		if (!headSha) throw new CommitError(`the branch ${branch} does not point at a commit`);
		// Ownership: a branch left by an earlier run holds a commit built on the same base.
		const head = await github("GET", `/git/commits/${headSha}`);
		const fromEarlierRun = Array.isArray(head?.parents) && head.parents.length === 1 && head.parents[0].sha === baseSha;
		if (!fromEarlierRun) throw new CommitError(`the branch ${branch} already exists and was not made from ${baseSha}, so it is not replaced`);
		// Do not move the branch under a pull request that targets something else.
		if ((await listOpen()).some((pull) => !isOurs(pull))) throw new CommitError(`an open pull request for ${branch} does not target ${base}, so the branch is not replaced`);
		await github("PATCH", `/git/refs/heads/${branch}`, { sha: commit.sha, force: true });
	} else if (ref.status !== 201 && ref.status !== 200) {
		throw new CommitError(`GitHub POST /git/refs failed with status ${ref.status}${describe(ref)}`, { status: ref.status });
	}

	const pull = await gateway.call("github", "POST", `${root}/pulls`, { title, head: branch, base, body });
	if (pull.status === 201 || pull.status === 200) {
		return { branch, commitSha: commit.sha, treeSha: tree.sha, pullNumber: pull.data.number, pullUrl: pull.data.html_url };
	}
	if (pull.status === 422) {
		// The branch now holds the new commit, so an open pull request with this exact head and base only needs new text.
		const ours = (await listOpen()).filter(isOurs);
		if (ours.length === 1) {
			const existing = await github("PATCH", `/pulls/${ours[0].number}`, { title, body });
			return { branch, commitSha: commit.sha, treeSha: tree.sha, pullNumber: existing.number, pullUrl: existing.html_url };
		}
	}
	throw new CommitError(`GitHub POST /pulls failed with status ${pull.status}${describe(pull)}`, { status: pull.status });
}
