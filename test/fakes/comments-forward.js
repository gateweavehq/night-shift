// The forward page order the comment lister used before the backwards read. Break checks use it to
// prove deletion regressions without depending on the implementation under test.
export async function listCommentsForward(gateway, number, { since, repo = "acme/widgets" } = {}) {
	const base = `/repos/${repo}/issues/${number}/comments${since ? `?since=${encodeURIComponent(since)}` : ""}`;
	const joiner = base.includes("?") ? "&" : "?";
	const items = new Map();
	for (let page = 1; page <= 20; page++) {
		const res = await gateway.call("github", "GET", `${base}${joiner}per_page=100&page=${page}`);
		if (res.status !== 200) throw Object.assign(new Error(`status ${res.status}`), { status: res.status });
		for (const item of res.data) items.set(item.id, item);
		if (res.data.length < 100) return [...items.values()];
	}
	throw new Error("too many pages");
}
