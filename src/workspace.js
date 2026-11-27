// A fresh working copy built from the Git Data API, never from `git clone`: the gateway only
// forwards the GitHub REST API. A local baseline commit lets `git diff` show what the coder did.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { boundedRedacted, redactKeyShapes } from "./log.js";

export const MAX_FILES = 2000;
export const MAX_BYTES = 50 * 1024 * 1024;

const FETCH_CONCURRENCY = 8;
const SYMLINK_MODE = "120000";
const SUPPORTED_MODES = new Set(["100644", "100755", SYMLINK_MODE]);

export class WorkspaceError extends Error {
	constructor(message) {
		super(message);
		this.name = "WorkspaceError";
	}
}

/** Runs git and resolves with its stdout. `input` goes to stdin, `env` is added to the environment. */
export function defaultRunGit(args, { cwd, input, env, redact = redactKeyShapes, maxBuffer = 256 * 1024 * 1024 } = {}) {
	return new Promise((resolve, reject) => {
		const child = execFile(
			"git",
			args,
			{ cwd, encoding: "buffer", maxBuffer, windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) },
			(error, stdout, stderr) => {
				if (error) {
					// When git's output passed maxBuffer, Node kept only the start of stderr: its end is a cut edge, so the
					// last `overlap` characters go (after redaction) before the 500-character tail is taken.
					// Only when stderr itself overflowed: Node's message names the stream, and a stdout overflow leaves the
					// stderr diagnostic whole.
					const cutAtEnd = error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && /^stderr /.test(String(error.message));
					const kept = boundedRedacted(new StringDecoder("utf8").end(Buffer.from(stderr ?? "")).trim(), { redact, side: "head", partial: cutAtEnd });
					const detail = boundedRedacted(kept, { limit: 500, redact, side: "tail", partial: false });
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
 * The handle on a working copy that already exists: `{ dir, baseSha, commitSha, changedFiles, changedPathCount, diff, diffOf }`.
 * `createWorkspace` returns one. A later process opens the same directory again with the two SHAs it
 * saved: `baseSha` is the local baseline commit, `commitSha` the GitHub commit the copy was built from.
 *
 * @param {object} options
 * @param {string} options.dir
 * @param {string} options.baseSha
 * @param {string} [options.commitSha]
 * @param {(args: string[], options: {cwd: string, input?: Buffer|string}) => Promise<Buffer>} [options.runGit]
 */
export function openWorkspace({ dir, baseSha, commitSha, redact = redactKeyShapes, runGit = (args, options) => defaultRunGit(args, { ...options, redact }) }) {
	if (!dir || !baseSha) throw new WorkspaceError("opening a working copy needs its directory and its baseline commit");
	const root = path.resolve(dir);
	const git = (args, options = {}) => runGit([...GIT_SETTINGS, ...args], { cwd: root, ...options });

	// Stage everything, so that new files show up, then compare the index with the baseline.
	// The comparison uses the baseline, so it still works if the coder made a commit of its own.
	async function stage() {
		await git(["add", "--all"]);
	}

	// Content comes from the staged blob, never from the working tree: a path the coder turned into a
	// link must not make us read whatever the link points at.
	async function changedFiles() {
		await stage();
		const raw = (await git(["diff", "--cached", "--raw", "-z", "--no-renames", "--no-ext-diff", "--no-abbrev", baseSha])).toString("utf8");
		const fields = raw.split("\0");
		const files = [];
		for (let i = 0; i + 1 < fields.length; i += 2) {
			const meta = fields[i];
			const filePath = fields[i + 1];
			// ":oldmode newmode oldsha newsha status"
			const parts = meta.replace(/^:/, "").split(" ");
			const [oldMode, newMode, , newSha] = parts;
			const code = parts[4]?.[0];
			if (!filePath) continue;
			const mode = code === "D" ? oldMode : newMode;
			if (!SUPPORTED_MODES.has(mode)) {
				throw new WorkspaceError(`${filePath} has mode ${mode}, which Night Shift cannot send (a submodule or a nested repository?)`);
			}
			if (code === "D") {
				files.push({ path: filePath, status: "deleted", mode, content: null });
				continue;
			}
			files.push({
				path: filePath,
				status: code === "A" ? "added" : "modified",
				mode,
				content: await git(["cat-file", "blob", newSha]),
			});
		}
		return files;
	}

	// How many paths differ from the baseline. Only the names are read: no blob is fetched and no mode is checked, so
	// a change `changedFiles` refuses (a nested repository, say) is still counted.
	async function changedPathCount() {
		await stage();
		const raw = (await git(["diff", "--cached", "--name-only", "-z", "--no-renames", "--no-ext-diff", baseSha])).toString("utf8");
		return raw.split("\0").filter(Boolean).length;
	}

	async function diff() {
		await stage();
		return (await git(["diff", "--cached", "--no-renames", "--no-ext-diff", "--no-color", baseSha])).toString("utf8");
	}

	// The unified diff of a list of changed files that was read earlier (and saved), without looking at the
	// working copy at all. The files are written into a scratch index of their own: the baseline tree, then
	// each file as it was given. Neither the working tree nor the real index takes part, so a write to the
	// copy after the files were read cannot change what this returns.
	async function diffOf(files) {
		const scratch = path.join(root, ".git", `night-shift-diff-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.index`);
		const env = { GIT_INDEX_FILE: scratch };
		try {
			await git(["read-tree", baseSha], { env });
			const lines = [];
			for (const file of files) {
				if (file.status === "deleted" || file.content === null || file.content === undefined) {
					lines.push(`0 ${"0".repeat(40)}\t${file.path}\0`);
					continue;
				}
				const sha = (await git(["hash-object", "-w", "--no-filters", "--stdin"], { input: file.content, env })).toString("utf8").trim();
				lines.push(`${file.mode} ${sha}\t${file.path}\0`);
			}
			if (lines.length > 0) await git(["update-index", "--add", "--remove", "-z", "--index-info"], { input: lines.join(""), env });
			return (await git(["diff", "--cached", "--no-renames", "--no-ext-diff", "--no-color", baseSha], { env })).toString("utf8");
		} finally {
			await rm(scratch, { force: true });
		}
	}

	return { dir: root, baseSha, commitSha, changedFiles, changedPathCount, diff, diffOf };
}

/**
 * Builds the working copy and returns `{ dir, baseSha, changedFiles, diff }`.
 *
 * @param {object} options
 * @param {{ call: Function }} options.gateway
 * @param {string} options.repo "owner/name"
 * @param {string} options.dir an empty or missing directory
 * @param {string} [options.branch] the branch to copy
 * @param {string} [options.commit] a commit to copy instead of the branch's head: a saved change is rebuilt on the
 *   commit it was made on
 * @param {(args: string[], options: {cwd: string, input?: Buffer|string}) => Promise<Buffer>} [options.runGit]
 * @param {string} [options.platform] only tests change this
 */
export async function createWorkspace({ gateway, repo, dir, branch = "main", commit, redact = redactKeyShapes, runGit = (args, options) => defaultRunGit(args, { ...options, redact }), platform = process.platform }) {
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
	let commitSha;
	if (commit !== undefined) {
		if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(String(commit))) throw new WorkspaceError(`not a commit id: ${String(commit)}`);
		commitSha = commit;
	} else {
		const ref = await get(`/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`);
		commitSha = ref?.object?.sha;
		if (ref?.object?.type !== "commit" || !commitSha) throw new WorkspaceError(`branch ${branch} does not point at a commit`);
	}
	const commitData = await get(`/git/commits/${commitSha}`);
	const treeSha = commitData?.tree?.sha;
	if (!treeSha) throw new WorkspaceError(`commit ${commitSha} has no tree`);
	const tree = await get(`/git/trees/${treeSha}?recursive=1`);
	if (tree.truncated) throw new WorkspaceError("the repository tree is truncated by GitHub: the repository is too large for Night Shift");

	// Regular files (100644, 100755) and symbolic links (120000) are copied as they are. Anything else
	// would be changed or dropped on the way, so it is refused by name instead.
	const blobs = [];
	for (const entry of tree.tree ?? []) {
		if (entry.type === "tree") continue;
		checkPath(entry.path);
		if (entry.type === "commit") {
			throw new WorkspaceError(`${entry.path} is a submodule (mode ${entry.mode}), which Night Shift cannot copy`);
		}
		if (entry.type !== "blob" || !SUPPORTED_MODES.has(entry.mode)) {
			throw new WorkspaceError(`${entry.path} has the entry type ${String(entry.type)} and mode ${String(entry.mode)}, which Night Shift cannot copy`);
		}
		blobs.push(entry);
	}
	if (blobs.length > MAX_FILES) {
		throw new WorkspaceError(`the repository has ${blobs.length} files, more than the limit of ${MAX_FILES}`);
	}
	const totalBytes = blobs.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
	if (totalBytes > MAX_BYTES) {
		throw new WorkspaceError(`the repository is ${totalBytes} bytes, more than the limit of ${MAX_BYTES}`);
	}

	async function fetchBlob(entry) {
		const blob = await get(`/git/blobs/${entry.sha}`);
		const content = blob.encoding === "base64" ? Buffer.from(blob.content ?? "", "base64") : Buffer.from(blob.content ?? "", "utf8");
		if (blobSha(content) !== entry.sha) throw new WorkspaceError(`blob ${entry.sha} for ${entry.path} did not arrive intact`);
		return content;
	}

	// Link targets come first, and a target that is not valid UTF-8 stops the build before any file's
	// blob is fetched or written: the link text would be changed on the way to the disk.
	const links = [];
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	for (const entry of blobs.filter((e) => e.mode === SYMLINK_MODE)) {
		const content = await fetchBlob(entry);
		let linkText;
		try {
			linkText = decoder.decode(content);
		} catch {
			throw new WorkspaceError(`${entry.path} is a symbolic link whose target is not valid UTF-8, which Night Shift cannot copy`);
		}
		if (linkText === "" || linkText.includes("\0")) throw new WorkspaceError(`${entry.path} is a symbolic link with an empty or unusable target`);
		links.push({ entry, content, linkText });
	}

	await mapLimit(
		blobs.filter((e) => e.mode !== SYMLINK_MODE),
		FETCH_CONCURRENCY,
		async (entry) => {
			const content = await fetchBlob(entry);
			const target = path.join(root, ...entry.path.split("/"));
			await mkdir(path.dirname(target), { recursive: true });
			await writeFile(target, content);
			if (entry.mode === "100755") await chmod(target, 0o755);
		},
	);

	// Links come last: a link never takes the place of a directory that a file needs. Where the disk
	// cannot hold a link (Windows), the file holds the link text and git is told it is a link.
	const nativeLinks = platform !== "win32";
	for (const { entry, content, linkText } of links) {
		const target = path.join(root, ...entry.path.split("/"));
		await mkdir(path.dirname(target), { recursive: true });
		if (nativeLinks) {
			await symlink(linkText, target);
		} else {
			await writeFile(target, content);
		}
	}

	const git = (args, options = {}) => runGit([...GIT_SETTINGS, ...args], { cwd: root, ...options });

	await git(["init", "--quiet"]);
	// A Windows disk has no executable bit and no links, so git must keep both in the index instead
	// of reading them from the files.
	await git(["config", "core.fileMode", nativeLinks ? "true" : "false"]);
	await git(["config", "core.symlinks", nativeLinks ? "true" : "false"]);
	await git(["add", "--all", "--force"]);
	const executable = blobs.filter((entry) => entry.mode === "100755").map((entry) => entry.path);
	if (executable.length > 0) {
		await git(["update-index", "--chmod=+x", "-z", "--stdin"], { input: `${executable.join("\0")}\0` });
	}
	if (links.length > 0) {
		// `git add` took a plain file for a link on Windows, so record the link itself. The target text
		// is written as a blob first, so the entry points at an object that exists.
		for (const { content } of links) await git(["hash-object", "-w", "--no-filters", "--stdin"], { input: content });
		const lines = links.map(({ entry }) => `${SYMLINK_MODE} ${entry.sha}\t${entry.path}\0`);
		await git(["update-index", "--add", "-z", "--index-info"], { input: lines.join("") });
	}
	await git(["commit", "--quiet", "--allow-empty", "--no-verify", "-m", `baseline ${commitSha}`]);
	const baseSha = (await git(["rev-parse", "HEAD"])).toString("utf8").trim();

	return openWorkspace({ dir: root, baseSha, commitSha, redact, runGit });
}
