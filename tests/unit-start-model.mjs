#!/usr/bin/env node

/**
 * A new session starts on a claude-bridge model when settings name the bridge as
 * defaultProvider without a defaultModel. pi ignores such a defaultProvider and takes
 * whichever provider has a key or profile in the environment first.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

const { resetAccountStateForTest } = await import("../src/accounts.js");
const { default: activate } = await import("../src/index.js");

const AUTO = { provider: "anthropic", id: "claude-opus-5-5" };
const FIRST = { provider: "claude-bridge", id: "claude-fable-5-2" };
const HAIKU = { provider: "claude-bridge", id: "claude-haiku-5-5" };

const change = ({ provider, id }) => ({ type: "model_change", provider, modelId: id });
const message = (role) => ({ type: "message", message: { role } });

/** Start one session through the whole extension; the models it was switched to. */
async function start({
	reason = "startup",
	argv = [],
	settings = { defaultProvider: "claude-bridge" },
	model = AUTO,
	scopedModels = [],
	branch = [change(model)],
	available = [AUTO, FIRST, HAIKU],
} = {}) {
	const handlers = [];
	const picked = [];
	const savedArgv = process.argv;
	process.argv = ["node", "pi", ...argv];
	const pi = {
		on: (event, handler) => { if (event === "session_start") handlers.push(handler); },
		registerProvider: () => {},
		getSettings: () => settings,
		setModel: async (next) => { picked.push(`${next.provider}/${next.id}`); return true; },
	};
	const ctx = {
		cwd: "/tmp",
		hasUI: false,
		mode: "print",
		model,
		scopedModels,
		modelRegistry: { getAvailable: () => available, getProvider: () => ({}) },
		sessionManager: { getSessionId: () => "start-model", getBranch: () => branch },
	};
	try {
		activate(pi);
		for (const handler of handlers) await handler({ type: "session_start", reason }, ctx);
	} finally {
		process.argv = savedArgv;
	}
	return picked;
}

describe("start model", () => {
	const title = process.title;
	beforeEach(() => { resetAccountStateForTest(); process.title = "pi"; });
	afterEach(() => { process.title = title; });

	it("moves a new session to the first available bridge model", async () => {
		assert.deepEqual(await start(), ["claude-bridge/claude-fable-5-2"]);
		assert.deepEqual(await start({ reason: "new" }), ["claude-bridge/claude-fable-5-2"]);
	});

	it("does nothing when the session is on the bridge already, or the bridge has no model", async () => {
		assert.deepEqual(await start({ model: HAIKU }), []);
		resetAccountStateForTest();
		assert.deepEqual(await start({ available: [AUTO] }), []);
	});

	it("follows settings: another or no defaultProvider, or a defaultModel, is left alone", async () => {
		for (const settings of [{}, { defaultProvider: "anthropic" }, { defaultProvider: "claude-bridge", defaultModel: "claude-opus-5-5" }]) {
			resetAccountStateForTest();
			assert.deepEqual(await start({ settings }), [], JSON.stringify(settings));
		}
	});

	it("leaves a model named on the command line, at startup and after /new", async () => {
		for (const argv of [["--model", "anthropic/claude-opus-5-5"], ["--provider", "anthropic", "--model", "opus"], ["-p", "--models", "anthropic/*", "hi"]]) {
			resetAccountStateForTest();
			assert.deepEqual(await start({ argv }), [], argv.join(" "));
			assert.deepEqual(await start({ argv, reason: "new" }), [], argv.join(" "));
		}
		// pi reads everything after -- as the prompt.
		resetAccountStateForTest();
		assert.deepEqual(await start({ argv: ["-p", "--", "--model"] }), ["claude-bridge/claude-fable-5-2"]);
	});

	it("leaves scoped models (enabledModels) alone", async () => {
		assert.deepEqual(await start({ scopedModels: [{ model: AUTO }] }), []);
	});

	it("leaves a session that has a conversation, and a reload, alone", async () => {
		const branch = [change(AUTO), message("user"), message("assistant")];
		for (const reason of ["startup", "resume", "fork"]) {
			resetAccountStateForTest();
			assert.deepEqual(await start({ reason, branch }), [], reason);
		}
		assert.deepEqual(await start({ reason: "reload" }), []);
	});

	it("starts on the bridge though another extension already added a message", async () => {
		assert.deepEqual(await start({ branch: [change(AUTO), { type: "custom_message" }] }), ["claude-bridge/claude-fable-5-2"]);
	});

	it("keeps the model of a session forked at its first message", async () => {
		// pi picks again there and records its pick last.
		assert.deepEqual(await start({ reason: "fork", branch: [change(AUTO), change(HAIKU), change(AUTO)] }), ["claude-bridge/claude-haiku-5-5"]);
		assert.deepEqual(await start({ reason: "fork", branch: [change(AUTO), change(FIRST), change(AUTO), change(AUTO)] }), [], "picked in /model");
	});

	it("leaves in-process child sessions alone", async () => {
		await start();
		assert.deepEqual(await start(), [], "a later startup is a subagent's");
	});

	it("leaves sessions of a program other than pi alone", async () => {
		process.title = "node";
		assert.deepEqual(await start(), []);
	});
});
