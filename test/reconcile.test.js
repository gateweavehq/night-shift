import assert from "node:assert/strict";
import { test } from "node:test";
import { createGateway } from "../src/gateway.js";
import { createGithub } from "../src/github.js";
import { marker } from "../src/ledger.js";
import { createLog } from "../src/log.js";
import { createQueue, reconcile } from "../src/queue.js";
import { createApp } from "../src/server.js";
import { startFakeGateway } from "./fakes/fake-gateway.js";

const label = [{ name: "night-shift" }];
const bot = "night-shift-bot";
const note = (id, login, step) => ({ id, user: { login }, body: `note\n\n${marker(step, {})}` });
const quiet = createLog({ write: () => {} });

test("start-up queues open labelled issues without a final marker", async () => {
	const fake = await startFakeGateway({
		issues: [
			{ number: 1, labels: label },
			{ number: 2, labels: label },
			{ number: 3, labels: label },
			{ number: 4, labels: label },
			{ number: 5, labels: label },
			{ number: 6, labels: label, state: "closed" },
			{ number: 7, labels: [{ name: "bug" }] },
			{ number: 8, labels: label, pull_request: {} },
		],
		comments: {
			2: [note(20, bot, "claimed")],
			3: [note(30, bot, "claimed"), note(31, bot, "merged")],
			4: [note(40, bot, "declined")],
			// A final marker typed by someone else does not count.
			5: [note(50, "intruder", "gave-up")],
		},
	});
	try {
		const gateway = createGateway({ listUrl: fake.listUrl });
		const github = createGithub({ gateway, repo: "acme/widgets" });
		const worked = [];
		const queue = createQueue({ process: async (n) => void worked.push(n), log: quiet });
		const queued = await reconcile({ github, queue, label: "night-shift", login: bot, log: quiet });
		await queue.idle();
		assert.deepEqual(queued, [1, 2, 5]);
		assert.deepEqual(worked, [1, 2, 5]);
	} finally {
		await fake.close();
	}
});

test("start-up claims a new issue once and does not claim an already claimed one again", async () => {
	const fake = await startFakeGateway({
		issues: [
			{ number: 1, labels: label },
			{ number: 2, labels: label },
			{ number: 3, labels: label },
		],
		comments: { 2: [note(20, bot, "claimed")], 3: [note(30, bot, "merged")] },
	});
	try {
		const seen = [];
		const app = createApp({
			config: { repo: "acme/widgets", label: "night-shift", agentLogin: bot, limits: {} },
			webhookSecret: "whsec-test",
			gateway: createGateway({ listUrl: fake.listUrl }),
			log: quiet,
			onIssue: async ({ number, entries }) => void seen.push([number, entries.length]),
		});
		await app.reconcile();
		await app.queue.idle();
		await app.reconcile(); // a second start-up must not claim again
		await app.queue.idle();
		assert.equal(fake.commentsOn(1).length, 1);
		assert.equal(fake.commentsOn(2).length, 1);
		assert.equal(fake.commentsOn(3).length, 1);
		// Issue 2 was claimed before, so its work resumes with the ledger it already has.
		assert.deepEqual(seen.filter(([n]) => n === 2).at(0), [2, 1]);
		assert.equal(seen.some(([n]) => n === 3), false);
	} finally {
		await fake.close();
	}
});

test("the queue runs one job at a time and does not queue an issue twice", async () => {
	let active = 0;
	let peak = 0;
	const order = [];
	const queue = createQueue({
		log: quiet,
		process: async (n) => {
			active++;
			peak = Math.max(peak, active);
			await new Promise((resolve) => setTimeout(resolve, 5));
			order.push(n);
			active--;
		},
	});
	assert.equal(queue.enqueue(1), true);
	assert.equal(queue.enqueue(1), false);
	assert.equal(queue.enqueue(2), true);
	await queue.idle();
	assert.equal(peak, 1);
	assert.deepEqual(order, [1, 2]);
	assert.equal(queue.enqueue(1), true); // done jobs can be queued again
	await queue.idle();
	assert.deepEqual(order, [1, 2, 1]);
});
