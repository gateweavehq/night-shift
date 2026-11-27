// The journal: one JSON line per ledger event in journal.jsonl, and a short lessons.md digest.
// The ledger on GitHub is the source of truth. A restore rolls this disk back, so the journal is a
// cache that replay() rebuilds from the ledger entries.
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { redactKeyShapes } from "./log.js";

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

const CLIP_MARKER = "...";

/** Fits text into `limit` bytes, or returns "" when not even a marker and one character fit. */
function clipToBytes(text, limit) {
	if (limit <= 0) return "";
	if (byteLength(text) <= limit) return text;
	const room = limit - byteLength(CLIP_MARKER);
	if (room <= 0) return "";
	const clipped = Buffer.from(text, "utf8").subarray(0, room).toString("utf8").replace(/�+$/, "").trimEnd();
	return clipped === "" ? "" : `${clipped}${CLIP_MARKER}`;
}

/** Renders the digest: the newest lessons that fit in the limit, oldest first. */
export function renderLessons(lessons, limit = MAX_LESSONS_BYTES, redact = redactKeyShapes) {
	const unique = [];
	// Each lesson is redacted whole before it is clipped to fit.
	for (const lesson of lessons.map((l) => oneLine(redact(String(l)))).filter((l) => l !== "")) {
		const at = unique.indexOf(lesson);
		if (at !== -1) unique.splice(at, 1);
		unique.push(lesson);
	}
	let budget = limit - byteLength(LESSONS_HEADER);
	const kept = [];
	for (let i = unique.length - 1; i >= 0; i--) {
		const line = clipToBytes(unique[i], budget - byteLength("- \n"));
		// Check the rendered line against what is left, so no lesson can push the digest over the limit.
		if (line === "" || byteLength(`- ${line}\n`) > budget) break;
		kept.unshift(line);
		budget -= byteLength(`- ${line}\n`);
		if (line !== unique[i]) break;
	}
	return kept.length === 0 ? LESSONS_HEADER.trimEnd() + "\n" : `${LESSONS_HEADER}${kept.map((l) => `- ${l}\n`).join("")}`;
}

// One queue per journal file, shared by every journal object made for it in this process.
const queues = new Map();
let tempCounter = 0;

function serialize(key, task) {
	const previous = queues.get(key) ?? Promise.resolve();
	const result = previous.then(task);
	const tail = result.catch(() => {});
	queues.set(key, tail);
	tail.then(() => {
		if (queues.get(key) === tail) queues.delete(key);
	});
	return result;
}

/**
 * @param {object} options
 * @param {string} options.dir where journal.jsonl and lessons.md live
 * @param {(text: string) => string} [options.redact] cleans each lesson before it is clipped into the digest
 */
export function createJournal({ dir, redact = redactKeyShapes }) {
	if (!dir) throw new Error("a journal needs a directory");
	const journalFile = path.resolve(dir, "journal.jsonl");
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

	// Compares the digest with the file, so a restore that rolled lessons.md back heals on the next
	// replay, while an unchanged digest is left alone (same bytes, same modification time).
	async function writeLessons(all) {
		const lessons = all.filter((e) => typeof e.lesson === "string").map((e) => e.lesson);
		const rendered = renderLessons(lessons, MAX_LESSONS_BYTES, redact);
		if ((await readIfExists(lessonsFile)) === rendered) return;
		const temp = `${lessonsFile}.${process.pid}.${++tempCounter}.tmp`;
		try {
			await writeFile(temp, rendered, "utf8");
			await rename(temp, lessonsFile);
		} catch (error) {
			await rm(temp, { force: true }).catch(() => {});
			throw error;
		}
	}

	async function replayNow(incoming) {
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
		await writeLessons([...have, ...added]);
		return added;
	}

	/**
	 * Appends the entries whose comment ids are missing, in order. Resolves with the ones it added.
	 * Calls on the same journal run one after another, so two overlapping replays cannot both add an id.
	 */
	function replay(incoming) {
		return serialize(journalFile, () => replayNow(incoming));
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
