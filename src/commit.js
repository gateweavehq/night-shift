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

// GitHub says "A pull request already exists for <owner>:<branch>." in the errors of a 422.
function alreadyExists(res, head) {
	return describe(res).toLowerCase().includes(`a pull request already exists for ${head.toLowerCase()}`);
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
 * @param {string[]} [input.ownedCommits] commits this run made on the branch earlier, as the caller recorded them.
 *   An existing branch is reused only when its head is one of them; any other branch is left alone and refused.
 * @returns {Promise<{ branch: string, commitSha: string, treeSha: string, pullNumber: number, pullUrl: string }>}
 */
export async function commitAndOpenPullRequest({ gateway, repo, issueNumber, baseSha, baseTree, files, title, body, message, base = "main", ownedCommits = [] }) {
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

	// The pull request must be ours: this exact repository, head and base.
	const owner = repo.split("/")[0];
	const listOpen = async () => {
		const open = await github("GET", `/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open`);
		return Array.isArray(open) ? open : [];
	};
	const isOurs = (pull) => pull?.head?.ref === branch && pull.head.repo?.full_name?.toLowerCase() === repo.toLowerCase() && pull.base?.ref === base;

	// Look at the branch before anything is uploaded, so a refusal leaves nothing behind. An existing
	// branch is reused only when its head is a commit this run made, as the caller recorded it. Having
	// the same parent proves nothing: anyone can make such a commit.
	let existingHead;
	const current = await gateway.call("github", "GET", `${root}/git/ref/heads/${branch}`);
	if (current.status === 200) {
		const object = current.data?.object;
		existingHead = object?.type === "commit" ? object.sha : undefined;
		if (!existingHead) throw new CommitError(`the branch ${branch} does not point at a commit, so it is not replaced`);
		if (!ownedCommits.includes(existingHead)) {
			throw new CommitError(`the branch ${branch} already exists and its head ${existingHead} is not a commit this run made, so it is not moved`);
		}
		// Do not move the branch under a pull request that targets something else.
		if ((await listOpen()).some((pull) => !isOurs(pull))) throw new CommitError(`an open pull request for ${branch} does not target ${base}, so the branch is not moved`);
	} else if (current.status !== 404) {
		throw new CommitError(`GitHub GET /git/ref/heads/${branch} failed with status ${current.status}${describe(current)}`, { status: current.status });
	}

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
	let commitSha;
	if (existingHead === undefined) {
		const commit = await github("POST", "/git/commits", {
			message: message ?? `Night Shift: ${title}\n\nFor issue #${issueNumber}.`,
			tree: tree.sha,
			parents: [baseSha],
		});
		commitSha = commit.sha;
		// The create call fails when the branch exists, so a branch that appeared in the meantime is never overwritten.
		const ref = await gateway.call("github", "POST", `${root}/git/refs`, { ref: `refs/heads/${branch}`, sha: commitSha });
		if (ref.status === 422) throw new CommitError(`GitHub refused to create the branch ${branch}, so it is left as it is${describe(ref)}`, { status: 422 });
		if (ref.status !== 201 && ref.status !== 200) throw new CommitError(`GitHub POST /git/refs failed with status ${ref.status}${describe(ref)}`, { status: ref.status });
	} else {
		const head = await github("GET", `/git/commits/${existingHead}`);
		if (head?.tree?.sha === tree.sha) {
			// The same work is already on the branch: nothing to move.
			commitSha = existingHead;
		} else {
			// A new commit on top of our own, so a plain (not forced) update succeeds only while the branch
			// still ends at that commit. If it moved, GitHub refuses and the error is surfaced.
			const commit = await github("POST", "/git/commits", {
				message: message ?? `Night Shift: ${title}\n\nFor issue #${issueNumber}.`,
				tree: tree.sha,
				parents: [existingHead],
			});
			commitSha = commit.sha;
			await github("PATCH", `/git/refs/heads/${branch}`, { sha: commitSha, force: false });
		}
	}

	const result = (data) => ({ branch, commitSha, treeSha: tree.sha, pullNumber: data.number, pullUrl: data.html_url });
	const pull = await gateway.call("github", "POST", `${root}/pulls`, { title, head: branch, base, body });
	if (pull.status === 201 || pull.status === 200) return result(pull.data);
	// Only GitHub's own "already exists for this head" answer means a pull request is there to reuse.
	// Any other 422 is a real refusal and is surfaced.
	if (pull.status === 422 && alreadyExists(pull, `${owner}:${branch}`)) {
		const ours = (await listOpen()).filter(isOurs);
		if (ours.length === 1) return result(await github("PATCH", `/pulls/${ours[0].number}`, { title, body }));
	}
	throw new CommitError(`GitHub POST /pulls failed with status ${pull.status}${describe(pull)}`, { status: pull.status });
}
