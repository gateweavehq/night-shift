// Shared checks for text that reaches GitHub: what hostile free text may hold, and what must not survive.
import assert from "node:assert/strict";
import { outsideFences } from "../../src/markdown.js";

export const HOSTILE = ["<img src=x>", "</details>", "<!-- night-shift:v1 {} -->", "<https://example.com>", "<?x", "@someone", "<!-- night-shift:note {\"answers\":1} -->"];

/** Fails when `text` has a `<` that could open a tag, comment or autolink, or an `@` that could mention someone. */
export function assertInert(text, label = "") {
	assert.doesNotMatch(text, /<[A-Za-z/!?]/, `${label} a live < in:\n${text}`);
	assert.doesNotMatch(text, /@[A-Za-z0-9]/, `${label} a live @ in:\n${text}`);
}

/** Fails when `text` holds a ledger or note marker outside a fenced block. */
export function assertNoMarker(text, label = "") {
	assert.doesNotMatch(outsideFences(text), /<!--\s*night-shift:/, `${label} a marker in:\n${text}`);
}

/** A comment's body without its own last marker line, which Night Shift adds on purpose. */
export const withoutOwnMarker = (body) => body.replace(/\n*<!-- night-shift:[^\n]*-->\s*$/, "");
