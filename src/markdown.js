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
	const lists = [];
	let fence = null;

	const indentation = (line) => {
		let width = 0;
		let index = 0;
		while (index < line.length) {
			if (line[index] === " ") width++;
			else if (line[index] === "\t") width += 4 - (width % 4);
			else break;
			index++;
		}
		return { width, index };
	};
	const whitespaceWidth = (text, start) => {
		let width = start;
		for (const char of text) width = char === " " ? width + 1 : width + (4 - (width % 4));
		return width - start;
	};
	const fenceOpen = (rest) => /^(`{3,}(?=[^`]*$)|~{3,})/.exec(rest);
	const fenceClose = (rest, open) => new RegExp(`^${open.char}{${open.length},}[\\t ]*$`).test(rest);
	const listOpen = (rest) => /^([-+*]|\d{1,9}[.)])([ \t]+)/.exec(rest);
	const thematicBreak = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

	for (const line of lines) {
		const leading = indentation(line);
		const indent = leading.width;
		const blank = line.trim() === "";
		if (fence) {
			const closeIndent = indent - fence.containerIndent;
			if (!blank && closeIndent >= 0 && closeIndent <= 3 && fenceClose(line.slice(leading.index), fence)) {
				fence = null;
				continue;
			}
			if (!blank && fence.containerIndent > indent) {
				// A container ends while its fence is open: the line belongs outside both.
				fence = null;
				while (lists.length > 0 && lists.at(-1).indent > indent) lists.pop();
			} else {
				continue;
			}
		}
		if (blank) {
			kept.push(line);
			continue;
		}

		while (lists.length > 0 && indent < lists.at(-1).indent) lists.pop();
		let containerIndent = lists.at(-1)?.indent ?? 0;
		let contentIndent = indent;
		let rest = line.slice(leading.index);
		while (contentIndent - containerIndent <= 3 && !thematicBreak.test(rest)) {
			const item = listOpen(rest);
			if (!item) break;
			const markerEnd = contentIndent + item[1].length;
			const padding = whitespaceWidth(item[2], markerEnd);
			// One to four spaces belong to the marker. Extra padding keeps the content indented.
			containerIndent = markerEnd + (padding >= 5 ? 1 : padding);
			lists.push({ indent: containerIndent });
			contentIndent = markerEnd + padding;
			rest = rest.slice(item[0].length);
		}

		const relativeIndent = contentIndent - containerIndent;
		if (relativeIndent <= 3) {
			const open = fenceOpen(rest);
			if (open) {
				fence = { char: open[1][0], length: open[1].length, containerIndent };
				// A fence after a marker still counts as content after that marker.
				kept.push(open[1]);
				continue;
			}
		}
		if (relativeIndent >= 4 && rest.startsWith("<!-- night-shift:")) {
			kept.push("indented code");
			continue;
		}
		kept.push(line);
	}
	return kept.join("\n");
}
