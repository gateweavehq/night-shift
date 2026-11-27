// The journal: one JSON line per ledger event in journal.jsonl, and a short lessons.md digest.
// The ledger on GitHub is the source of truth. A restore rolls this disk back, so the journal is a
// cache that replay() rebuilds from the ledger entries.
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const MAX_LESSONS_BYTES = 2048;

const LESSONS_HEADER = "# Lessons from earlier runs\n\n";

async function readIfExists(file) {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

function oneLine(text) {
	return String(text).replace(/\s+/g, " ").trim();
}

function byteLength(text) {
	return Buffer.byteLength(text, "utf8");
}

function clipToBytes(text, limit) {
	if (byteLength(text) <= limit) return text;
	const marker = "...";
	let clipped = Buffer.from(text, "utf8").subarray(0, limit - marker.length).toString("utf8").replace(/�+$/, "");
	clipped = clipped.trimEnd();
	return `${clipped}${marker}`;
}

/** Renders the digest: the newest lessons that fit in the limit, oldest first. */
export function renderLessons(lessons, limit = MAX_LESSONS_BYTES) {
	const unique = [];
	for (const lesson of lessons.map(oneLine).filter((l) => l !== "")) {
		const at = unique.indexOf(lesson);
		if (at !== -1) unique.splice(at, 1);
		unique.push(lesson);
	}
	let budget = limit - byteLength(LESSONS_HEADER);
	const kept = [];
	for (let i = unique.length - 1; i >= 0; i--) {
		const room = budget - byteLength("- \n");
		if (room <= 0) break;
		const line = clipToBytes(unique[i], room);
		kept.unshift(line);
		budget -= byteLength(`- ${line}\n`);
		if (line !== unique[i]) break;
	}
	return kept.length === 0 ? LESSONS_HEADER.trimEnd() + "\n" : `${LESSONS_HEADER}${kept.map((l) => `- ${l}\n`).join("")}`;
}

/**
 * @param {object} options
 * @param {string} options.dir where journal.jsonl and lessons.md live
 */
export function createJournal({ dir }) {
	if (!dir) throw new Error("a journal needs a directory");
	const journalFile = path.join(dir, "journal.jsonl");
	const lessonsFile = path.join(dir, "lessons.md");

	async function entries() {
		const text = await readIfExists(journalFile);
		if (text === null) return [];
		const out = [];
		for (const line of text.split("\n")) {
			if (line.trim() === "") continue;
			try {
				const entry = JSON.parse(line);
				if (entry && typeof entry === "object" && entry.commentId !== undefined) out.push(entry);
			} catch {
				// A crash can leave half a line behind. Skip it: replay() restores it from the ledger.
			}
		}
		return out;
	}

	async function writeLessons(all) {
		const lessons = all.filter((e) => typeof e.lesson === "string").map((e) => e.lesson);
		const temp = `${lessonsFile}.tmp`;
		await writeFile(temp, renderLessons(lessons), "utf8");
		await rename(temp, lessonsFile);
	}

	/** Appends the entries whose comment ids are missing, in order. Resolves with the ones it added. */
	async function replay(incoming) {
		await mkdir(dir, { recursive: true });
		const have = await entries();
		const seen = new Set(have.map((e) => String(e.commentId)));
		const added = [];
		for (const entry of incoming) {
			if (!entry || entry.commentId === undefined || entry.commentId === null) {
				throw new Error("a journal entry needs the id of its ledger comment");
			}
			const id = String(entry.commentId);
			if (seen.has(id)) continue;
			seen.add(id);
			added.push(entry);
		}
		if (added.length > 0) {
			const text = await readIfExists(journalFile);
			const lead = text !== null && text !== "" && !text.endsWith("\n") ? "\n" : "";
			await appendFile(journalFile, lead + added.map((e) => `${JSON.stringify(e)}\n`).join(""), "utf8");
		}
		// Rewritten every time, so that a restore that rolled lessons.md back heals on the next replay.
		await writeLessons([...have, ...added]);
		return added;
	}

	return {
		journalFile,
		lessonsFile,
		entries,
		replay,
		/** Records one event. Resolves with true when it was new. */
		async append(entry) {
			return (await replay([entry])).length === 1;
		},
		/** The digest that goes into the coder's prompt. */
		async lessons() {
			return (await readIfExists(lessonsFile)) ?? renderLessons([]);
		},
		/** The newest test command an entry recorded, or null. */
		async testCommand() {
			const all = await entries();
			for (let i = all.length - 1; i >= 0; i--) {
				const command = all[i].testCommand;
				if (typeof command === "string" && command.trim() !== "") return command.trim();
			}
			return null;
		},
	};
}
