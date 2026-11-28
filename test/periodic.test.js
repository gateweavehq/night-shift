import assert from "node:assert/strict";
import { test } from "node:test";
import { createPeriodicScan } from "../src/periodic.js";
import { manualTimers } from "./fakes/periodic-timers.js";

test("a slow scan never overlaps itself", async () => {
	const timers = manualTimers();
	let active = 0;
	let peak = 0;
	let runs = 0;
	const scanResolvers = [];
	const periodic = createPeriodicScan({
		intervalMs: 60_000,
		log: { error() {} },
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		scan: () =>
			new Promise((resolve) => {
				runs++;
				active++;
				peak = Math.max(peak, active);
				scanResolvers.push(() => {
					active--;
					resolve();
				});
			}),
	});
	assert.deepEqual(timers.waits(), [60_000]);
	timers.fireOldest();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(runs, 1);
	assert.equal(timers.count(), 0);
	scanResolvers.shift()();
	await periodic.idle();
	assert.equal(timers.count(), 1);
	timers.fireOldest();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(runs, 2);
	scanResolvers.shift()();
	await periodic.idle();
	assert.equal(peak, 1);
	periodic.stop();
});

test("only one timer is outstanding, so a frozen process has no catch-up burst", async () => {
	const timers = manualTimers();
	const scanResolvers = [];
	const periodic = createPeriodicScan({
		intervalMs: 100,
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		scan: () => new Promise((resolve) => scanResolvers.push(resolve)),
	});
	assert.deepEqual(timers.waits(), [60_000]);
	// The process wakes late and the one due timer fires. No further timer exists while that scan runs.
	timers.fireOldest();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(scanResolvers.length, 1);
	assert.equal(timers.count(), 0);
	scanResolvers.shift()();
	await periodic.idle();
	assert.equal(timers.count(), 1);
	periodic.stop();
});

test("the interval is clamped and non-numbers are refused", () => {
	for (const value of [Number.NaN, Number.POSITIVE_INFINITY, "60000", null]) {
		assert.throws(() => createPeriodicScan({ scan() {}, intervalMs: value, setTimer() {}, clearTimer() {} }), /numeric intervalMs/);
	}
	for (const [given, wait] of [
		[1, 60_000],
		[60_000, 60_000],
		[24 * 60 * 60_000, 24 * 60 * 60_000],
		[Number.MAX_SAFE_INTEGER, 24 * 60 * 60_000],
	]) {
		const timers = manualTimers();
		const periodic = createPeriodicScan({ scan() {}, intervalMs: given, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
		assert.deepEqual(timers.waits(), [wait]);
		periodic.stop();
	}
});

test("a throwing logger does not stop the timer chain", async () => {
	const timers = manualTimers();
	let runs = 0;
	const periodic = createPeriodicScan({
		intervalMs: 60_000,
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		log: {
			error() {
				throw new Error("log failed");
			},
		},
		scan() {
			runs++;
			throw new Error("scan failed");
		},
	});
	await timers.fireOldest();
	await periodic.idle();
	assert.equal(runs, 1);
	assert.equal(timers.count(), 1);
	periodic.stop();
});
