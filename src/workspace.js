// A fresh working copy built from the Git Data API, never from `git clone`: the gateway only
// forwards the GitHub REST API. A local baseline commit lets `git diff` show what the coder did.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const MAX_FILES = 2000;
export const MAX_BYTES = 50 * 1024 * 1024;

const FETCH_CONCURRENCY = 8;

export class WorkspaceError extends Error {
	constructor(message) {
		super(message);
		this.name = "WorkspaceError";
	}
}

/** Runs git and resolves with its stdout. `input` goes to stdin. */
export function defaultRunGit(args, { cwd, input } = {}) {
	return new Promise((resolve, reject) => {
		const child = execFile(
			"git",
			args,
			{ cwd, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, windowsHide: true },
			(error, stdout, stderr) => {
				if (error) {
					const detail = Buffer.from(stderr ?? "").toString("utf8").trim().slice(-500);
					reject(new WorkspaceError(`git ${args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? ""} failed: ${detail || error.message}`));
					return;
				}
				resolve(stdout);
			},
		);
		if (input !== undefined) child.stdin.end(input);
	});
}

// Options that keep the local repository from depending on the machine's git configuration.
const GIT_SETTINGS = [
	"-c", "core.autocrlf=false",
	"-c", "core.safecrlf=false",
	"-c", "commit.gpgsign=false",
	"-c", "core.quotepath=false",
	"-c", "user.name=night-shift",
	"-c", "user.email=",
];

function blobSha(content) {
	return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

function checkPath(entryPath) {
	const segments = entryPath.split("/");
	const bad =
		entryPath === "" ||
		entryPath.startsWith("/") ||
		entryPath.includes("\\") ||
		entryPath.includes("\0") ||
		segments.some((s) => s === "" || s === "." || s === ".." || s.toLowerCase() === ".git");
	if (bad) throw new WorkspaceError(`the repository tree holds a path that is not safe to write: ${JSON.stringify(entryPath)}`);
}

async function mapLimit(items, limit, fn) {
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			await fn(items[index]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Builds the working copy and returns `{ dir, baseSha, changedFiles, diff }`.
 *
 * @param {object} options
 * @param {{ call: Function }} options.gateway
 * @param {string} options.repo "owner/name"
 * @param {string} options.dir an empty or missing directory
 * @param {string} [options.branch] the branch to copy
 * @param {(args: string[], options: {cwd: string, input?: Buffer|string}) => Promise<Buffer>} [options.runGit]
 * @param {string} [options.platform] only tests change this
 */
export async function createWorkspace({ gateway, repo, dir, branch = "main", runGit = defaultRunGit, platform = process.platform }) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || repo.split("/").some((part) => /^\.+$/.test(part))) throw new WorkspaceError(`not a repository name: ${String(repo)}`);
	if (!dir) throw new WorkspaceError("a working directory is required");
	const root = path.resolve(dir);

	await mkdir(root, { recursive: true });
	if ((await readdir(root)).length > 0) throw new WorkspaceError(`the working directory is not empty: ${root}`);

	async function get(apiPath) {
		const { status, data } = await gateway.call("github", "GET", `/repos/${repo}${apiPath}`);
		if (status !== 200) throw new WorkspaceError(`GitHub answered ${status} for GET ${apiPath.split("?")[0]}`);
		return data;
	}

	// Ref, then commit, then the recursive tree, then the blobs.
	const ref = await get(`/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`);
	const commitSha = ref?.object?.sha;
	if (ref?.object?.type !== "commit" || !commitSha) throw new WorkspaceError(`branch ${branch} does not point at a commit`);
	const commit = await get(`/git/commits/${commitSha}`);
	const treeSha = commit?.tree?.sha;
	if (!treeSha) throw new WorkspaceError(`commit ${commitSha} has no tree`);
	const tree = await get(`/git/trees/${treeSha}?recursive=1`);
	if (tree.truncated) throw new WorkspaceError("the repository tree is truncated by GitHub: the repository is too large for Night Shift");

	// Symlinks (120000) are written as plain files holding the link target. Submodules (commit) are skipped.
	const blobs = (tree.tree ?? []).filter((entry) => entry.type === "blob");
	if (blobs.length > MAX_FILES) {
		throw new WorkspaceError(`the repository has ${blobs.length} files, more than the limit of ${MAX_FILES}`);
	}
	const totalBytes = blobs.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
	if (totalBytes > MAX_BYTES) {
		throw new WorkspaceError(`the repository is ${totalBytes} bytes, more than the limit of ${MAX_BYTES}`);
	}
	for (const entry of blobs) checkPath(entry.path);

	await mapLimit(blobs, FETCH_CONCURRENCY, async (entry) => {
		const blob = await get(`/git/blobs/${entry.sha}`);
		const content = blob.encoding === "base64" ? Buffer.from(blob.content ?? "", "base64") : Buffer.from(blob.content ?? "", "utf8");
		if (blobSha(content) !== entry.sha) throw new WorkspaceError(`blob ${entry.sha} for ${entry.path} did not arrive intact`);
		const target = path.join(root, ...entry.path.split("/"));
		await mkdir(path.dirname(target), { recursive: true });
		await writeFile(target, content);
		if (entry.mode === "100755") await chmod(target, 0o755);
	});

	const git = (args, options = {}) => runGit([...GIT_SETTINGS, ...args], { cwd: root, ...options });

	await git(["init", "--quiet"]);
	// A Windows disk has no executable bit, so git ignores file modes there. Keep the bit in the index.
	if (platform !== "win32") await git(["config", "core.fileMode", "true"]);
	await git(["add", "--all", "--force"]);
	const executable = blobs.filter((entry) => entry.mode === "100755").map((entry) => entry.path);
	if (executable.length > 0) {
		await git(["update-index", "--chmod=+x", "-z", "--stdin"], { input: `${executable.join("\0")}\0` });
	}
	await git(["commit", "--quiet", "--allow-empty", "--no-verify", "-m", `baseline ${commitSha}`]);
	const baseSha = (await git(["rev-parse", "HEAD"])).toString("utf8").trim();

	// Stage everything, so that new files show up, then compare the index with the baseline.
	// The comparison uses the baseline, so it still works if the coder made a commit of its own.
	async function stage() {
		await git(["add", "--all"]);
	}

	async function changedFiles() {
		await stage();
		const raw = (await git(["diff", "--cached", "--raw", "-z", "--no-renames", "--no-ext-diff", baseSha])).toString("utf8");
		const fields = raw.split("\0");
		const files = [];
		for (let i = 0; i + 1 < fields.length; i += 2) {
			const meta = fields[i];
			const filePath = fields[i + 1];
			// ":oldmode newmode oldsha newsha status"
			const parts = meta.replace(/^:/, "").split(" ");
			const [oldMode, newMode] = parts;
			const code = parts[4]?.[0];
			if (!filePath) continue;
			if (code === "D") {
				files.push({ path: filePath, status: "deleted", mode: oldMode === "100755" ? "100755" : "100644", content: null });
				continue;
			}
			files.push({
				path: filePath,
				status: code === "A" ? "added" : "modified",
				mode: newMode === "100755" ? "100755" : "100644",
				content: await readFile(path.join(root, ...filePath.split("/"))),
			});
		}
		return files;
	}

	async function diff() {
		await stage();
		return (await git(["diff", "--cached", "--no-renames", "--no-ext-diff", "--no-color", baseSha])).toString("utf8");
	}

	return { dir: root, baseSha, commitSha, changedFiles, diff };
}
