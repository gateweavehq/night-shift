import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("the package has no npm dependencies", async () => {
	const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
	for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
		assert.equal(pkg[field], undefined, `${field} must stay empty: Night Shift uses only Node's built-ins`);
	}
});
