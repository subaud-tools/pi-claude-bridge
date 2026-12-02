/**
 * The usage-bus fallback warnings stay on the parent session's UI when a headless
 * subagent's session_start reaches the adapter owner (upstream #292's piUI rule).
 * Its own file: the activation below must be the process's first, the adapter owner.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { QueryContext } from "../src/query-state.js";

const mod = await import("../src/index.js");
const { __test } = mod;

const model = { api: "anthropic-messages", provider: "anthropic", id: "claude-haiku-4-5", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

it("a headless subagent's session_start does not take the owner's fallback warnings", async () => {
	const starts = [];
	mod.default({ on: (event, fn) => { if (event === "session_start") starts.push(fn); }, registerProvider: () => {} });
	const emitStart = (sid, hasUI, notify) => {
		for (const fn of starts) fn({}, { cwd: "/tmp", hasUI, ui: { notify }, modelRegistry: { getProvider: () => ({}) }, sessionManager: { getSessionId: () => sid } });
	};
	const notices = [];
	emitStart("parent", true, (message) => notices.push(message));
	emitStart("subagent", false, () => { throw new Error("no-op UI should not be called"); });
	// Not through piUI: this checks the standalone path the owner bound.
	__test.setPiUI(null);

	const c = new QueryContext();
	c.currentPiStream = { push: () => {}, end: () => {} };
	c.currentOnResponse = () => {};
	c.resetTurnState(model);
	async function* stream() { yield { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1791580200, rateLimitType: "five_hour" } }; }
	await __test.consumeQuery(stream(), new Map(), model, () => false, c);

	assert.equal(notices.length, 1);
	assert.match(notices[0], /rate limit reached \(five_hour\)/);
});
