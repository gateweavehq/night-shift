// A stand-in for createWorkspace() from src/workspace.js: it writes a repository's files to the
// given directory and answers changedFiles() and diff() by comparing with those files. No git.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

async function walk(dir, prefix = "") {
	const out = {};
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
		if (entry.isDirectory()) Object.assign(out, await walk(path.join(dir, entry.name), rel));
		else out[rel] = await readFile(path.join(dir, entry.name));
	}
	return out;
}

/**
 * @param {Record<number|string, Record<string, string>>} repos files of the repository, by issue number
 * @param {{ calls?: object[], baseSha?: string }} [options]
 * @returns the function to pass to createRunner as `createWorkspace`; it builds for the issue named in the directory.
 *   Its `open` property stands in for `openWorkspace`.
 */
export function createFakeWorkspaceFactory(repos, { calls = [], baseSha = "base-sha" } = {}) {
	const filesOf = (dir) => {
		const number = Number(/issue-(\d+)/.exec(dir)?.[1]);
		const base = repos[number] ?? repos.default;
		if (!base) throw new Error(`the fake repository has no files for issue ${number}`);
		return base;
	};

	// The handle on a directory that holds the working copy, as openWorkspace() gives it.
	function handle(dir, base) {
		async function changedFiles() {
			const now = await walk(dir);
			const files = [];
			for (const [file, content] of Object.entries(now)) {
				if (!(file in base)) files.push({ path: file, status: "added", mode: "100644", content });
				else if (content.toString("utf8") !== base[file]) files.push({ path: file, status: "modified", mode: "100644", content });
			}
			for (const file of Object.keys(base)) {
				if (!(file in now)) files.push({ path: file, status: "deleted", mode: "100644", content: null });
			}
			return files.sort((a, b) => a.path.localeCompare(b.path));
		}
		const show = (files) => files.map((f) => `--- ${f.path} (${f.status})\n${f.content?.toString("utf8") ?? ""}`).join("\n");
		return {
			dir,
			baseSha: "local-baseline",
			commitSha: baseSha,
			changedFiles,
			async changedPathCount() {
				return (await changedFiles()).length;
			},
			async diff() {
				return show(await changedFiles());
			},
			// Like the real one: the diff of the files it is given, with no look at the directory.
			async diffOf(files) {
				return show(files);
			},
		};
	}

	async function createWorkspace({ dir, repo, branch }) {
		const base = filesOf(dir);
		await mkdir(dir, { recursive: true });
		if ((await readdir(dir)).length > 0) throw new Error("the working directory is not empty");
		calls.push({ dir, repo, branch });
		for (const [file, content] of Object.entries(base)) {
			await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
			await writeFile(path.join(dir, file), content);
		}
		return handle(dir, base);
	}

	// Like openWorkspace(): the directory must already hold a working copy.
	createWorkspace.open = async ({ dir }) => {
		await readdir(dir);
		return handle(dir, filesOf(dir));
	};
	return createWorkspace;
}
