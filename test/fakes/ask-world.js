// One owner, one repository, one open issue (5) and one pull request (7), over the fake gateway.
import { createAskAndMerge } from "../../src/ask.js";
import { createFakeAskGateway } from "./fake-ask-gateway.js";

export const SHA = "a".repeat(40);
const quiet = { info() {}, warn() {}, error() {} };

// The agent and the owner share one login, as they do with the GitHub connector.
// The gateway of the latest world(): a comment event is built after its world.
let current;

/**
 * A signed `issue_comment.created` payload. A webhook body is only a hint, so the comment is also stored on the
 * pull request as GitHub would hold it. By default GitHub holds what the payload says. `shown` changes that:
 * `{ login, body, number }` for a comment GitHub holds differently, `null` for one GitHub does not have.
 */
export function commentEvent(body, { login = "owner", sender = login, number = 7, pull = true, shown } = {}) {
	let id = 987_654;
	if (shown !== null) {
		const real = { login, body, number, ...shown };
		id = current.comment(real.number, real.login, real.body).id;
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
	const gateway = createFakeAskGateway({ agentLogin: "owner" });
	current = gateway;
	gateway.addIssue(5);
	gateway.addPull(7, { sha: SHA });
	const config = { repo: "acme/widgets", label: "night-shift", agentLogin: "owner", ownerLogin: "owner" };
	// Each call is a fresh process over the same GitHub state: a restart.
	const build = (extra = {}) => createAskAndMerge({ gateway, config, log: quiet, ...extra });
	return { gateway, config, build };
}
