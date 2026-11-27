import assert from "node:assert/strict";
import { test } from "node:test";
import { isFinal, marker, readLedger } from "../src/ledger.js";

const bot = { login: "night-shift-bot" };
const comment = (id, login, body) => ({ id, user: { login }, body });

test("marker is one HTML comment line that readLedger can parse", () => {
	const line = marker("claimed", { attempt: 1 });
	assert.equal(line, '<!-- night-shift:v1 {"step":"claimed","attempt":1} -->');
	const [entry] = readLedger([comment(9, "night-shift-bot", `Picked up.\n\n${line}`)], bot);
	assert.deepEqual(entry, { step: "claimed", attempt: 1, commentId: 9 });
});

test("marker survives text that would close an HTML comment", () => {
	const line = marker("attempt-failed", { lesson: "a --> b --- c" });
	assert.equal(line.split("\n").length, 1);
	assert.equal(line.slice("<!-- ".length, -" -->".length).includes("--"), false);
	const [entry] = readLedger([comment(1, "night-shift-bot", line)], bot);
	assert.equal(entry.lesson, "a --> b --- c");
});

test("marker rejects an unknown step and keeps its own step name", () => {
	assert.throws(() => marker("nonsense"), /unknown ledger step/);
	assert.equal(JSON.parse(marker("green", { step: "merged" }).slice(20, -4)).step, "green");
});

test("readLedger trusts only comments by the agent login", () => {
	const forged = marker("merged", { pr: 1 });
	const entries = readLedger(
		[
			comment(1, "someone-else", forged),
			comment(2, "Night-Shift-Bot", marker("claimed", { attempt: 1 })),
			comment(3, "night-shift-bot", "no marker here"),
			comment(4, "night-shift-bot", `${marker("green")}\nfollowed by text`),
			comment(5, "night-shift-bot", "<!-- night-shift:v1 {not json} -->"),
			comment(6, "night-shift-bot", marker("checkpoint", { id: "v12" })),
		],
		bot,
	);
	assert.deepEqual(entries.map((e) => [e.commentId, e.step]), [[2, "claimed"], [6, "checkpoint"]]);
	assert.deepEqual(readLedger([comment(1, "night-shift-bot", marker("claimed"))], { login: "" }), []);
});

test("isFinal sees merged, declined and gave-up only", () => {
	assert.equal(isFinal([{ step: "claimed" }, { step: "green" }]), false);
	for (const step of ["merged", "declined", "gave-up"]) assert.equal(isFinal([{ step: "claimed" }, { step }]), true);
});
