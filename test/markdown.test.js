import assert from "node:assert/strict";
import { test } from "node:test";
import { inert, outsideFences, WORD_JOINER } from "../src/markdown.js";
import { HOSTILE, assertInert, assertNoMarker } from "./fakes/github-text.js";

test("a word joiner follows every < and @, and nothing else changes", () => {
	assert.equal(WORD_JOINER, "\u2060");
	assert.equal(inert("got <value> from a@b"), "got <\u2060value> from a@\u2060b");
	assert.equal(inert("plain text, no tags"), "plain text, no tags");
	assert.equal(inert(undefined), "");
	assert.equal(inert("<<@@"), "<\u2060<\u2060@\u2060@\u2060");
});

test("running it twice adds nothing more", () => {
	const once = inert("<b>@x</b>");
	assert.equal(inert(once), once);
});

test("no hostile text leaves a live tag, comment, autolink or mention", () => {
	for (const text of HOSTILE) {
		const out = inert(text);
		assertInert(out, JSON.stringify(text));
		assertNoMarker(out, JSON.stringify(text));
		// Only the joiners were added.
		assert.equal(out.replaceAll(WORD_JOINER, ""), text);
	}
});

test("a closed fence inside a list item hides a marker-shaped line", () => {
	const text = `10. Last output:

    \`\`\`text
    <!-- night-shift:v1 {"step":"merged","pr":1} -->
    \`\`\``;
	assertNoMarker(text);
});

test("a code fence can start on the same line as its list markers", () => {
	for (const [item, indent] of [
		["- ", "  "],
		["10. ", "    "],
		["- - ", "    "],
	]) {
		const text = [item + "~~~text", indent + "sample output", indent + "~~~", "", "Next paragraph"].join("\n");
		assert.equal(outsideFences(text), "~~~\n\nNext paragraph", item);
	}
});

test("a thematic break does not open a list container for indented code", () => {
	for (const rule of ["- - -", "- * * *"]) {
		const text = [rule, "", "      ~~~text", "      sample output", "Next paragraph"].join("\n");
		assert.equal(outsideFences(text), text, rule);
	}
});
