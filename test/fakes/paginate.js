// One page of a list, with the Link header GitHub sends when there is more than one page.
// `omitLast` leaves `last` out, as a Link header may.
export function pageOfList(list, searchParams, pathname, { omitLast = false } = {}) {
	const perPage = Number(searchParams.get("per_page") ?? 30);
	const page = Number(searchParams.get("page") ?? 1);
	const last = Math.max(1, Math.ceil(list.length / perPage));
	const link = (target, rel) => `<https://api.github.com${pathname}?per_page=${perPage}&page=${target}>; rel="${rel}"`;
	const links = [];
	if (page < last) links.push(link(page + 1, "next"), ...(omitLast ? [] : [link(last, "last")]));
	if (page > 1) links.push(link(Math.min(page - 1, last), "prev"), link(1, "first"));
	return { data: list.slice((page - 1) * perPage, page * perPage), headers: links.length > 0 ? { link: links.join(", ") } : {} };
}
