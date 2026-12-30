/**
 * CLAUDE_BRIDGE_SUBSCRIPTION=1: every Claude Code query leaves aside an API key, an auth
 * token and Bedrock, from the shell (child env) and from ~/.claude/settings.json (settings).
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

const { default: activate, __test } = await import("../src/index.js");

const BLANKS = { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_USE_BEDROCK: "" };
const SHELL = { ANTHROPIC_API_KEY: "sk-ant-fake", ANTHROPIC_AUTH_TOKEN: "fake", CLAUDE_CODE_USE_BEDROCK: "1" };
const NAMES = [...Object.keys(SHELL), "CLAUDE_BRIDGE_SUBSCRIPTION"];
const context = { systemPrompt: "Answer.", messages: [{ role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 }] };

const ctx = {
	cwd: process.cwd(), mode: "rpc", ui: { notify() {} },
	sessionManager: { getSessionId: () => "subscription", getEntries: () => [] },
	modelRegistry: { getProvider: () => undefined },
};

let saved, handlers, provider;
beforeEach(() => {
	saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
	Object.assign(process.env, SHELL);
	delete process.env.CLAUDE_BRIDGE_SUBSCRIPTION;
	handlers = new Map();
	activate({
		on: (event, handler) => handlers.set(event, handler),
		registerProvider: (_name, config) => { provider = config; },
		registerTool() {},
		appendEntry() {},
	});
});
afterEach(() => {
	handlers.get("session_shutdown")({}, ctx);
	__test.setQuery(null);
	__test.setUsageControlQuery();
	__test.resetSharedSession();
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

/** Options of the query `start` launches; the double answers with an error result at once. */
async function launched(start) {
	let options;
	__test.setQuery((params) => {
		options = params.options;
		const q = (async function* () { yield { type: "result", subtype: "success", is_error: true, result: "stop here" }; })();
		q.interrupt = async () => {};
		q.close = () => {};
		return q;
	});
	await start();
	assert.ok(options, "a query was started");
	return options;
}

const model = () => ({ ...provider.models[0], provider: "claude-bridge", api: "claude-bridge" });
const queries = {
	"a provider turn": (env) => launched(() => provider.streamSimple(model(), { ...context, tools: [] }, { sessionId: "subscription", env }).result()),
	"a one-off call": (env) => launched(() => __test.isolatedStreamFn(model(), context, { env }).result()),
	"the usage refresh": async () => {
		let options;
		__test.setUsageControlQuery((params) => {
			options = params.options;
			return { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => { throw new Error("stop here"); }, close() {} };
		});
		handlers.get("session_start")({ reason: "startup" }, ctx);
		await globalThis[Symbol.for("pi.provider-usage.bus.v1")].adapters()[0].refresh({ timeoutMs: 1_000 }).catch(() => {});
		return options;
	},
};
const pick = (env) => Object.fromEntries(Object.keys(SHELL).filter((name) => name in env).map((name) => [name, env[name]]));

describe("CLAUDE_BRIDGE_SUBSCRIPTION", () => {
	for (const [name, run] of Object.entries(queries)) {
		it(`makes ${name} leave the key, the token and Bedrock aside`, async () => {
			process.env.CLAUDE_BRIDGE_SUBSCRIPTION = "1";
			// A stored credential's env is no way around it either.
			const options = await run({ ANTHROPIC_API_KEY: "sk-ant-stored" });
			assert.deepEqual(options.settings.env, BLANKS);
			assert.deepEqual(pick(options.env), {});
			assert.deepEqual(pick(process.env), SHELL, "pi's own environment is not modified");
		});

		it(`changes nothing for ${name} when unset or not 1`, async () => {
			for (const value of [undefined, "0"]) {
				if (value !== undefined) process.env.CLAUDE_BRIDGE_SUBSCRIPTION = value;
				const options = await run();
				assert.equal("env" in options.settings, false);
				assert.deepEqual(pick(options.env), SHELL);
			}
		});
	}
});
