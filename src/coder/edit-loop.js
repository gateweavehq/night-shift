// The fallback coder: two plain chat turns, no CLI. First the model names the files it wants to read,
// then it returns the new content of the files it changes. We write them, after checking every path.
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { redactKeyShapes } from "../log.js";

const MAX_READ_FILES = 10;
const MAX_WRITE_FILES = 20;
const MAX_LISTED_FILES = 1000;
const MAX_FILE_BYTES = 100_000;
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

const PICK_SCHEMA = {
	type: "object",
	additionalProperties: false,
	required: ["files"],
	properties: { files: { type: "array", maxItems: MAX_READ_FILES, items: { type: "string" } } },
};

const EDIT_SCHEMA = {
	type: "object",
	additionalProperties: false,
	required: ["files"],
	properties: {
		files: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["path", "content"],
				properties: { path: { type: "string" }, content: { type: "string" } },
			},
		},
	},
};

const SYSTEM_PROMPT = "You edit a repository by answering in JSON. You cannot run commands. Follow the rules in the user's message.";

function insideRoot(root, target) {
	const rel = relative(root, target);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Windows ignores trailing dots and spaces in a name and also answers to the short name GIT~1, so
// all of these reach the same Git metadata folder.
function isGitName(part) {
	const name = part.toLowerCase().replace(/[. ]+$/, "");
	return name === ".git" || /^git~\d+$/.test(name);
}

/**
 * Resolves `path` against `root` and throws when it would leave the working copy, or touch .git.
 * The check runs on the canonical destination, not only on the spelling: a link inside the
 * repository can point outside it or at .git, and so can a link in any parent of a new file.
 * Callers use it before they read a file and before they write one.
 * @returns {Promise<string>} the absolute path
 */
export async function resolveInside(root, path) {
	if (typeof path !== "string" || path === "" || path.includes("\0")) throw new Error("the model gave an empty or invalid path");
	const clean = path.replaceAll("\\", "/");
	if (clean.startsWith("/") || /^[A-Za-z]:/.test(clean)) throw new Error(`path "${path}" is absolute`);
	if (clean.split("/").some(isGitName)) throw new Error(`path "${path}" is inside .git`);
	const rootReal = await realpath(root);
	const target = resolve(rootReal, clean);
	if (!insideRoot(rootReal, target)) throw new Error(`path "${path}" is outside the working copy`);
	// The deepest part that exists may be a link. The rest does not exist yet, so it cannot be one.
	let existing = target;
	for (;;) {
		try {
			await lstat(existing);
			break;
		} catch {
			existing = dirname(existing);
		}
	}
	let existingReal;
	try {
		existingReal = await realpath(existing);
	} catch {
		// A link that points at nothing: there is no destination to check, so do not follow it.
		throw new Error(`path "${path}" goes through a link that cannot be resolved`);
	}
	if (existingReal !== rootReal && !insideRoot(rootReal, existingReal)) throw new Error(`path "${path}" leaves the working copy through a link`);
	const canonical = resolve(existingReal, relative(existing, target));
	if (canonical !== rootReal && relative(rootReal, canonical).split(sep).some(isGitName)) {
		throw new Error(`path "${path}" reaches .git through a link`);
	}
	return target;
}

async function listFiles(root) {
	const found = [];
	async function walk(dir) {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (found.length >= MAX_LISTED_FILES) return;
			if (entry.isDirectory()) {
				if (!SKIPPED_DIRS.has(entry.name)) await walk(join(dir, entry.name));
			} else if (entry.isFile()) {
				found.push(relative(root, join(dir, entry.name)).split(sep).join("/"));
			}
		}
	}
	await walk(root);
	return found.sort();
}

/**
 * @param {object} options
 * @param {{ chat: Function }} options.models the client from src/models.js
 * @param {string} options.model
 * @param {(text: string) => string} [options.redact] runs on the summary, which lists file names the model chose
 */
export function createEditLoopCoder({ models, model, redact = redactKeyShapes }) {
	if (!models || !model) throw new TypeError("the edit loop needs models and a model");

	return {
		async run({ prompt, workdir }) {
			const started = Date.now();
			const names = await listFiles(workdir);
			const turn1 = [
				{ role: "system", content: SYSTEM_PROMPT },
				{
					role: "user",
					content: `${prompt}\n\nFiles in the repository:\n${names.join("\n")}\n\nName up to ${MAX_READ_FILES} files you need to read before you make the change.`,
				},
			];
			const picked = await models.chat({ model, messages: turn1, schema: PICK_SCHEMA, schemaName: "files_to_read" });

			// A bad name here only costs the model a file it wanted, so skip it instead of failing.
			const contents = [];
			for (const name of (picked.json.files ?? []).filter((item) => typeof item === "string").slice(0, MAX_READ_FILES)) {
				try {
					const path = await resolveInside(workdir, name);
					const data = await readFile(path);
					if (data.length <= MAX_FILE_BYTES) contents.push({ path: name, content: data.toString("utf8") });
				} catch {
					// Missing, unreadable or outside the working copy.
				}
			}

			const turn2 = [
				...turn1,
				{ role: "assistant", content: picked.content },
				{
					role: "user",
					content:
						`These are the files you asked for, as JSON:\n${JSON.stringify({ files: contents })}\n\n` +
						"Return the complete new content of every file you change or add, as { files: [{ path, content }] }. Return only files that change.",
				},
			];
			const edit = await models.chat({ model, messages: turn2, schema: EDIT_SCHEMA, schemaName: "edited_files" });

			const edits = Array.isArray(edit.json.files) ? edit.json.files : [];
			if (edits.length === 0) return { ok: false, summary: "The model changed no files.", durationMs: Date.now() - started, files: [] };
			if (edits.length > MAX_WRITE_FILES) throw new Error(`the model returned ${edits.length} files, more than the limit of ${MAX_WRITE_FILES}`);

			// Check every path before the first write, so a bad one leaves the working copy untouched.
			const targets = [];
			for (const item of edits) {
				if (typeof item?.content !== "string") throw new Error("the model returned a file without content");
				targets.push({ path: await resolveInside(workdir, item.path), name: item.path, content: item.content });
			}
			for (const target of targets) {
				await mkdir(dirname(target.path), { recursive: true });
				await writeFile(target.path, target.content);
			}
			const files = targets.map((target) => target.name);
			return { ok: true, summary: redact(`Wrote ${files.length} file(s): ${files.join(", ")}`), durationMs: Date.now() - started, files };
		},
	};
}
