import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createJournal, MAX_LESSONS_BYTES, renderLessons } from "../src/journal.js";

async function withDir(fn) {
	const dir = await mkdtemp(path.join(tmpdir(), "ns-journal-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const entry = (commentId, extra = {}) => ({ commentId, step: "attempt-failed", attempt: 1, ...extra });

test("a missing journal is empty", async () => {
	await withDir(async (dir) => {
		const journal = createJournal({ dir });
		assert.deepEqual(await journal.entries(), []);
		assert.equal(await journal.testCommand(), null);
		assert.match(await journal.lessons(), /^# Lessons/);
	});
});

test("append writes one line per event, with its comment id, and skips a repeat", async () => {
	await withDir(async (dir) => {
		const journal = createJournal({ dir });
		assert.equal(await journal.append(entry(101, { lesson: "build first" })), true);
		assert.equal(await journal.append(entry(101, { lesson: "build first" })), false);
		assert.equal(await journal.append(entry(102, { step: "green" })), true);
		const lines = (await readFile(journal.journalFile, "utf8")).trimEnd().split("\n");
		assert.equal(lines.length, 2);
		assert.equal(JSON.parse(lines[0]).commentId, 101);
		assert.deepEqual(
			(await journal.entries()).map((e) => e.commentId),
			[101, 102],
		);
	});
});

test("replay appends only the missing comment ids, so replaying twice changes nothing", async () => {
	await withDir(async (dir) => {
		const journal = createJournal({ dir });
		const ledger = [entry("c1", { lesson: "one" }), entry("c2", { lesson: "two" }), entry("c2", { lesson: "two" })];
		const first = await journal.replay(ledger);
		assert.deepEqual(first.map((e) => e.commentId), ["c1", "c2"]);
		const snapshot = await readFile(journal.journalFile, "utf8");
		const lessons = await readFile(journal.lessonsFile, "utf8");

		assert.deepEqual(await journal.replay(ledger), []);
		assert.equal(await readFile(journal.journalFile, "utf8"), snapshot);
		assert.equal(await readFile(journal.lessonsFile, "utf8"), lessons);

		const more = await journal.replay([...ledger, entry("c3", { lesson: "three" })]);
		assert.deepEqual(more.map((e) => e.commentId), ["c3"]);
	});
});

test("replay after a restore that lost the file rebuilds it from the ledger", async () => {
	await withDir(async (dir) => {
		const ledger = [entry(1, { lesson: "tests import from dist" }), entry(2, { step: "green", testCommand: "npm test" })];
		await createJournal({ dir }).replay(ledger);
		await rm(path.join(dir, "journal.jsonl"));
		await rm(path.join(dir, "lessons.md"));
		const reborn = createJournal({ dir });
		assert.equal((await reborn.replay(ledger)).length, 2);
		assert.match(await reborn.lessons(), /tests import from dist/);
		assert.equal(await reborn.testCommand(), "npm test");
	});
});

test("an entry without a comment id is refused", async () => {
	await withDir(async (dir) => {
		await assert.rejects(createJournal({ dir }).replay([{ step: "green" }]), /id of its ledger comment/);
	});
});

test("a half-written last line is skipped and does not break the next append", async () => {
	await withDir(async (dir) => {
		const journal = createJournal({ dir });
		await journal.append(entry(1));
		await appendFile(journal.journalFile, '{"commentId": 2, "ste');
		assert.deepEqual((await journal.entries()).map((e) => e.commentId), [1]);
		await journal.append(entry(2));
		assert.deepEqual((await journal.entries()).map((e) => e.commentId), [1, 2]);
	});
});

test("testCommand returns the newest recorded command", async () => {
	await withDir(async (dir) => {
		const journal = createJournal({ dir });
		await journal.append(entry(1, { testCommand: "pytest" }));
		await journal.append(entry(2));
		await journal.append(entry(3, { testCommand: "npm test" }));
		assert.equal(await journal.testCommand(), "npm test");
	});
});

test("lessons.md stays within 2 KB and keeps the newest lessons", async () => {
	await withDir(async (dir) => {
		const journal = createJournal({ dir });
		const entries = [];
		for (let i = 0; i < 60; i++) entries.push(entry(i, { lesson: `lesson number ${i}: ${"x".repeat(60)}` }));
		await journal.replay(entries);
		const text = await readFile(journal.lessonsFile, "utf8");
		assert.ok(Buffer.byteLength(text) <= MAX_LESSONS_BYTES);
		assert.match(text, /lesson number 59:/);
		assert.doesNotMatch(text, /lesson number 0:/);
	});
});

test("renderLessons clips one huge lesson, counts bytes not characters, and drops repeats", () => {
	const huge = renderLessons(["é".repeat(5000)]);
	assert.ok(Buffer.byteLength(huge) <= MAX_LESSONS_BYTES);
	assert.ok(huge.includes("..."));
	assert.doesNotMatch(huge, /�/);

	const text = renderLessons(["a", "b", "a", "  ", "multi\nline  lesson"]);
	assert.equal(text, "# Lessons from earlier runs\n\n- b\n- a\n- multi line lesson\n");
});

test("lessons.md is rewritten from the journal, so a stale copy heals", async () => {
	await withDir(async (dir) => {
		const journal = createJournal({ dir });
		await journal.replay([entry(1, { lesson: "real" })]);
		await writeFile(journal.lessonsFile, "stale");
		await journal.replay([]);
		assert.match(await journal.lessons(), /- real/);
	});
});
