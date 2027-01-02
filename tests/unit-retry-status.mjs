/**
 * While Claude's address didn't answer, pi showed only "Working" for many minutes:
 * Claude Code reports each retry as an api_retry message, and the bridge dropped it.
 * The messages below are as Claude Code sent them against a local server that never
 * answered, and one that answered every request with a 501.
 */
import { afterEach, beforeEach, it } from "node:test";
import assert from "node:assert/strict";

const mod = await import("../src/index.js");
const { __test } = mod;
let provider;
mod.default({ on() {}, registerProvider: (_id, value) => { provider = value; } });

const retry = (attempt, over) => ({ type: "system", subtype: "api_retry", attempt, max_retries: 10, retry_delay_ms: 2030, error_status: null, error: "unknown", ...over });
const streamEvent = (event) => ({ type: "stream_event", event });
const settle = () => new Promise((r) => setTimeout(r, 20));

// What pi's footer shows now, by status key.
let footer, controller, send, sends;
const shown = () => [...footer.values()];

beforeEach(() => {
	footer = new Map();
	sends = [];
	__test.setPiUI({ notify() {}, setStatus: (key, text) => { text === undefined ? footer.delete(key) : footer.set(key, text); } });
	// A query that yields what the test sends, until it is closed.
	__test.setQuery(({ prompt, options }) => {
		let close;
		const at = sends.length;
		const closed = new Promise((r) => { close = () => r(undefined); });
		const gen = (async function* () {
			await prompt[Symbol.asyncIterator]().next();
			yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume };
			for (;;) {
				const message = await Promise.race([new Promise((r) => { send = sends[at] = async (m) => { r(m); await settle(); }; }), closed]);
				if (!message) return;
				yield message;
			}
		})();
		gen.interrupt = async () => {};
		gen.close = close;
		return gen;
	});
	controller = new AbortController();
});

afterEach(() => {
	controller.abort();
	__test.setQuery(null);
	__test.setPiUI(null);
});

async function ask(sessionId = "pi-retry") {
	const stream = provider.streamSimple(provider.models[0], { messages: [{ role: "user", content: "Say ok", timestamp: 1 }], tools: [] },
		{ sessionId, signal: controller.signal });
	await settle();
	return stream;
}

it("says that Claude doesn't answer, which try it is, and the reason when there is one", async () => {
	await ask();
	await send(retry(3));
	assert.deepEqual(shown(), ["Claude doesn't answer. Trying again, 3 of 10."]);
	await send(retry(4, { error_status: 501, error: "server_error" }));
	assert.deepEqual(shown(), ["Claude doesn't answer: its server reports an error. Trying again, 4 of 10."]);
});

it("clears it when the answer starts, and when the person stops the turn", async () => {
	const stream = await ask();
	await send(retry(1));
	assert.equal(shown().length, 1);
	await send(streamEvent({ type: "message_start", message: { id: "msg_1" } }));
	assert.deepEqual(shown(), []);

	await send(retry(1));
	assert.equal(shown().length, 1);
	controller.abort();
	assert.equal((await stream.result()).stopReason, "aborted");
	assert.deepEqual(shown(), []);
});

it("leaves the count out where it is another limit's own", async () => {
	await ask();
	await send(retry(1, { max_retries: 1, no_response: { waited_ms: 75000 } }));
	assert.deepEqual(shown(), ["Claude doesn't answer. Trying again."]);
});

it("keeps saying it for a query that still waits when another gets its answer", async () => {
	await ask("pi-a");
	await ask("pi-b");
	await sends[0](retry(3));
	await sends[1](retry(1));
	assert.deepEqual(shown(), ["Claude doesn't answer. Trying again, 1 of 10."]);
	await sends[1](streamEvent({ type: "message_start", message: { id: "msg_b" } }));
	assert.deepEqual(shown(), ["Claude doesn't answer. Trying again, 3 of 10."]);
	await sends[0](streamEvent({ type: "message_start", message: { id: "msg_a" } }));
	assert.deepEqual(shown(), []);
});
