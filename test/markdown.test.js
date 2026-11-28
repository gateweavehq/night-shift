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

test("an unclosed fence in a bare bullet ends when the bullet ends", () => {
	const footer = "<!-- night-shift:v1 {\"step\":\"merged\",\"pr\":1} -->";
	const text = ["-", "  ```text", "  output", footer].join("\n");
	assert.equal(outsideFences(text), ["-", "```", footer].join("\n"));
});

test("later ordered items keep their numbers inside one ordered list", () => {
	const footer = "<!-- night-shift:v1 {\"step\":\"merged\",\"pr\":1} -->";
	const text = ["1. one", "2. ```text", "   output", footer].join("\n");
	assert.equal(outsideFences(text), ["1. one", "```", footer].join("\n"));
});

test("an ordered list marker after 1 is a paragraph continuation when it interrupts a paragraph", () => {
	const markerLine = "    <!-- night-shift:v1 {\"step\":\"merged\",\"pr\":1} -->";
	const text = ["A paragraph", "    -", "10. still the paragraph", markerLine].join("\n");
	assert.equal(outsideFences(text), ["A paragraph", "    -", "10. still the paragraph", "indented code"].join("\n"));
	const listed = ["A paragraph", "", "10. a list", "    ```text", "    output", "    ```"].join("\n");
	assert.equal(outsideFences(listed), ["A paragraph", "", "10. a list", "```"].join("\n"));
});

test("an ordered sibling may start one space left of the first marker", () => {
	const footer = "<!-- night-shift:v1 {\"step\":\"merged\",\"pr\":1} -->";
	const text = [" 1. one", "2. ```text", "   output", "   ```", footer].join("\n");
	assert.equal(outsideFences(text), [" 1. one", "```", footer].join("\n"));
});

test("a bare dash after a list item is a sibling, not a Setext underline", () => {
	const footer = "<!-- night-shift:v1 {\"step\":\"merged\",\"pr\":1} -->";
	for (const dash of ["-", "- "]) {
		const text = ["- one", dash, "  ```text", "  output", footer].join("\n");
		assert.equal(outsideFences(text), ["- one", dash, "```", footer].join("\n"), JSON.stringify(dash));
	}
	const tabbed = ["- one", "-\t", "    ```text", "    output", "    ```", "    after"].join("\n");
	assert.equal(outsideFences(tabbed), ["- one", "-\t", "```", "    after"].join("\n"));
});

test("a single dash under a paragraph is a Setext underline, not a list", () => {
	const footer = "<!-- night-shift:v1 {\"step\":\"merged\",\"pr\":1} -->";
	const text = ["paragraph", "-", "  ```text", "  output", footer].join("\n");
	assert.equal(outsideFences(text), ["paragraph", "-", "```"].join("\n"));
});

test("an ATX heading is not a paragraph that a numbered list continues", () => {
	const footer = "<!-- night-shift:v1 {\"step\":\"merged\",\"pr\":1} -->";
	const text = ["# heading", "2. ```text", "   output", "   ```", footer].join("\n");
	assert.equal(outsideFences(text), ["# heading", "```", footer].join("\n"));
});

test("a thematic break does not open a list container for indented code", () => {
	for (const rule of ["- - -", "- * * *"]) {
		const text = [rule, "", "      ~~~text", "      sample output", "Next paragraph"].join("\n");
		assert.equal(outsideFences(text), text, rule);
	}
});
