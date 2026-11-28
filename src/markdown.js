// Free text that reaches GitHub (a pull request body or a comment) is rendered as Markdown and posted as the owner.
// A `<` there can open raw HTML (or a forged hidden marker), and an `@name` notifies that account. A U+2060 WORD
// JOINER right after every `<` and `@` stops both, and it is invisible: on GitHub's renderer a code span with
// `got <value>` still shows `got <value>`, `<img src=x>` and `<!-- ... -->` show as text, and `@octocat` is no mention.
//
// It is applied to the whole text, code spans included. Finding code spans would take a Markdown parser that agrees
// with GitHub's on every edge (link destinations, escaped backticks); one that disagrees would let raw HTML through.

export const WORD_JOINER = "\u2060";

/** `text` with a word joiner after every `<` and `@` that lacks one. Running it twice changes nothing more. */
export function inert(text) {
	return String(text ?? "").replace(/[<@](?!\u2060)/g, `$&${WORD_JOINER}`);
}

// Marker lines count only outside a Markdown fence: test output is quoted, not a state change.
export function outsideFences(text) {
	// Markdown line endings leave Unicode separators inside marker data intact.
	const lines = String(text ?? "").split(/\r\n|[\n\r]/);
	const kept = [];
	let fence = null;
	for (const line of lines) {
		if (fence) {
			const close = new RegExp(`^ {0,3}${fence.char}{${fence.length},}[\\t ]*$`);
			if (close.test(line)) fence = null;
			continue;
		}
		const open = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line);
		if (open) {
			fence = { char: open[1][0], length: open[1].length };
			// A fence after a marker still counts as content after that marker.
			kept.push(open[1]);
			continue;
		}
		kept.push(line);
	}
	return kept.join("\n");
}
