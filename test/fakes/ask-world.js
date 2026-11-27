// One owner, one repository, one open issue (5) and one pull request (7), over the fake gateway.
import { createAskAndMerge } from "../../src/ask.js";
import { createFakeAskGateway } from "./fake-ask-gateway.js";

export const SHA = "a".repeat(40);
const quiet = { info() {}, warn() {}, error() {} };

// The agent and the owner share one login, as they do with the GitHub connector.
// What GitHub shows for the comments the tests made up. Ids are unique across the whole run.
const published = new Map();
let nextEventId = 90_000;

/**
 * A signed `issue_comment.created` payload, and the comment as GitHub shows it. By default GitHub shows what the
 * payload says. `shown` changes that: `{ login, body, number, repo }` for a comment GitHub shows differently, `null` for one
 * GitHub does not have.
 */
export function commentEvent(body, { login = "owner", sender = login, number = 7, pull = true, shown } = {}) {
	const id = nextEventId++;
	if (shown !== null) {
		const real = { login, body, number, ...shown };
		published.set(id, {
			id,
			body: real.body,
			user: { login: real.login },
			issue_url: `https://api.github.com/repos/${real.repo ?? "acme/widgets"}/issues/${real.number}`,
		});
	}
	return {
		action: "created",
		issue: { number, ...(pull ? { pull_request: {} } : {}) },
		comment: { id, body, user: { login } },
		sender: { login: sender },
		repository: { full_name: "acme/widgets" },
	};
}

export function world() {
	const gateway = createFakeAskGateway({ agentLogin: "owner", published });
	gateway.addIssue(5);
	gateway.addPull(7, { sha: SHA });
	const config = { repo: "acme/widgets", label: "night-shift", agentLogin: "owner", ownerLogin: "owner" };
	// Each call is a fresh process over the same GitHub state: a restart.
	const build = (extra = {}) => createAskAndMerge({ gateway, config, log: quiet, ...extra });
	return { gateway, config, build };
}
