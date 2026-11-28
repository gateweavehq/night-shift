import assert from "node:assert/strict";
import { test } from "node:test";
import { createPeriodicScan } from "../src/periodic.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a slow scan never overlaps itself", async () => {
	let active = 0;
	let peak = 0;
	let runs = 0;
	const periodic = createPeriodicScan({
		intervalMs: 10,
		log: { error() {} },
		scan: async () => {
			runs++;
			active++;
			peak = Math.max(peak, active);
			await sleep(35);
			active--;
		},
	});
	await sleep(115);
	periodic.stop();
	await periodic.idle();
	assert.equal(peak, 1);
	assert.ok(runs >= 2, `runs: ${runs}`);
});

test("only one timer is outstanding, so a frozen process has no catch-up burst", async () => {
	const timers = [];
	const scanResolvers = [];
	const periodic = createPeriodicScan({
		intervalMs: 100,
		setTimer: (fn) => {
			const timer = { fn };
			timers.push(timer);
			return timer;
		},
		clearTimer() {},
		scan: () => new Promise((resolve) => scanResolvers.push(resolve)),
	});
	assert.equal(timers.length, 1);
	// The process wakes late and the one due timer fires. No further timer exists while that scan runs.
	timers.shift().fn();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(scanResolvers.length, 1);
	assert.equal(timers.length, 0);
	// Calling the same due callback again, as a timer implementation may do only erroneously, does not overlap.
	scanResolvers.shift()();
	await periodic.idle();
	assert.equal(timers.length, 1);
	periodic.stop();
});
