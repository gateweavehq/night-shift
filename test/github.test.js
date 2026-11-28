import assert from "node:assert/strict";
import { test } from "node:test";
import { createGithub } from "../src/github.js";
import { pageOfList } from "./fakes/paginate.js";

test("a backward list that reaches the page cap warns and says how much was scanned", async () => {
	const comments = Array.from({ length: 5 }, (_, index) => ({ id: index + 1, user: { login: "owner" }, body: "note" }));
	const gateway = {
		call: async (provider, method, path) => {
			const url = new URL(path, "http://fake");
			if (provider !== "github" || method !== "GET" || url.pathname !== "/repos/acme/widgets/issues/5/comments") return { status: 404, data: {} };
			return { status: 200, ...pageOfList(comments, url.searchParams, url.pathname) };
		},
	};
	const warnings = [];
	const github = createGithub({
		gateway,
		repo: "acme/widgets",
		perPage: 1,
		maxPages: 2,
		log: { warn: (message, fields) => warnings.push({ message, ...fields }) },
	});
	const listed = await github.listComments(5);
	// The cap means a partial answer: newest backwards pages only, still oldest first.
	assert.deepEqual(listed.map((comment) => comment.id), [4, 5]);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0].message, /page cap/);
	assert.equal(warnings[0].maxPages, 2);
});
