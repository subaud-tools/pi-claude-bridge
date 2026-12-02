/**
 * The active account decides where a turn's Claude Code session lives and which
 * login its child uses. A session written under one account's folder cannot be
 * resumed from another's, so a switch must rebuild in the new folder.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession, openSession } from "cc-session-io";
import { stateFor } from "./lib/session-state.mjs";

const { __test } = await import("../src/index.js");
const acc = await import("../src/accounts.js");

const temp = (prefix) => mkdtempSync(join(tmpdir(), prefix));
const history = () => [
	{ role: "user", content: "Hi", timestamp: 1 },
	{ role: "assistant", content: [{ type: "text", text: "Hello." }], provider: "claude-bridge", timestamp: 1 },
	{ role: "user", content: "Next", timestamp: 1 },
];
const PI = "pi-account-routing";
// Upstream's sync signature: (messages, cwd, toolNames, model, piSessionId, traceCallId, promptDigest, claudeDir).
const sync = (cwd, claudeDir) => __test.syncSharedSession(history(), cwd, new Map(), "", PI, undefined, "", undefined, claudeDir);

/** A session recorded under claudeDir, registered as the pi session's mirror. */
function seed(cwd, claudeDir) {
	const sessionId = randomUUID();
	const s = createSession({ sessionId, projectPath: cwd, claudeDir });
	const state = stateFor(s, history().slice(0, 2), "", { claudeDir });
	s.save();
	__test.setSharedSession(PI, state);
	return sessionId;
}

afterEach(() => {
	__test.resetSharedSession();
	acc.resetAccountStateForTest();
});

describe("session placement follows the account", () => {
	it("resumes when the session already lives in this account's folder", () => {
		const cwd = temp("route-cwd-"), dirA = temp("route-a-");
		try {
			const sessionId = seed(cwd, dirA);
			const result = sync(cwd, dirA);
			assert.equal(result.sessionId, sessionId);
			assert.equal(result.created, false, "resumed, not rebuilt");
		} finally { rmSync(cwd, { recursive: true, force: true }); rmSync(dirA, { recursive: true, force: true }); }
	});

	it("rebuilds a new session in the new folder after a switch, leaving the old file alone", () => {
		const cwd = temp("route-cwd-"), dirA = temp("route-a-"), dirB = temp("route-b-");
		try {
			const sessionId = seed(cwd, dirA);
			const result = sync(cwd, dirB);
			assert.ok(result.sessionId, "rebuilds from pi's history");
			assert.notEqual(result.sessionId, sessionId, "a new id: the old one belongs to the other folder");
			// The mirror moves when the query commits (upstream), not in sync: the
			// new session's file is what shows the folder it was built in.
			const rebuilt = openSession({ sessionId: result.sessionId, projectPath: cwd, claudeDir: dirB });
			assert.deepEqual(rebuilt.messages.map((m) => m.type), ["user", "assistant"]);
			assert.equal(openSession({ sessionId, projectPath: cwd, claudeDir: dirA }).messages.length, 2, "old file untouched");
		} finally { for (const d of [cwd, dirA, dirB]) rmSync(d, { recursive: true, force: true }); }
	});

	it("defaults the folder to the active account's", () => {
		const cwd = temp("route-cwd-"), dirA = temp("route-a-"), dirB = temp("route-b-");
		try {
			const sessionId = seed(cwd, dirA);
			acc.setActiveAccount({ id: "b1", name: "b", configDir: dirB });
			const result = sync(cwd);
			assert.notEqual(result.sessionId, sessionId);
			assert.equal(openSession({ sessionId: result.sessionId, projectPath: cwd, claudeDir: dirB }).messages.length, 2);
		} finally { for (const d of [cwd, dirA, dirB]) rmSync(d, { recursive: true, force: true }); }
	});

	it("builds an unattributed call's session in the active account's folder", () => {
		const cwd = temp("route-cwd-"), dirB = temp("route-b-");
		try {
			acc.setActiveAccount({ id: "b1", name: "b", configDir: dirB });
			// A call that carries no pi session id syncs with piSessionId null.
			const id = __test.syncSharedSession(history(), cwd, new Map(), "", null, undefined, "").sessionId;
			assert.equal(openSession({ sessionId: id, projectPath: cwd, claudeDir: dirB }).messages.length, 2);
		} finally { for (const d of [cwd, dirB]) rmSync(d, { recursive: true, force: true }); }
	});
});

describe("child environment and errors follow the account", () => {
	it("a direct pi-ai call (upstream's isolated path) runs under the active account", async () => {
		const dirB = "/tmp/accounts/b1";
		acc.setActiveAccount({ id: "b1", name: "b", configDir: dirB });
		const launches = [];
		__test.setQuery(({ options }) => {
			launches.push(options);
			const q = (async function* () { yield { type: "result", subtype: "success", is_error: false, result: "ok" }; })();
			q.interrupt = async () => {};
			q.close = () => {};
			return q;
		});
		try {
			const model = { id: "claude-haiku-4-5", api: "claude-bridge", provider: "claude-bridge", reasoning: false, input: ["text"], contextWindow: 200_000, maxTokens: 64_000 };
			const context = { systemPrompt: "Answer.", messages: [{ role: "user", content: [{ type: "text", text: "go" }], timestamp: 0 }] };
			const result = await __test.streamDirectCall(model, context, {}).result();
			assert.equal(result.stopReason, "stop", result.errorMessage);
			assert.equal(launches[0].env.CLAUDE_CONFIG_DIR, dirB, "the isolated child logs in as the active account");
			assert.equal(launches[0].env.MUSTER_HOOK_DISABLE, "1");
		} finally {
			__test.setQuery(null);
		}
	});

	it("the usage refresh applies the active account at each refresh", async () => {
		const dirB = "/tmp/accounts/b1";
		acc.setActiveAccount({ id: "b1", name: "b", configDir: dirB });
		let queryInput;
		const sdkQuery = {
			usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() { return Promise.resolve({}); },
			close() {},
		};
		await __test.refreshClaudeUsage(
			{ timeoutMs: 1_000 },
			{ query: (input) => { queryInput = input; return sdkQuery; }, cwd: "/tmp", env: { HOME: "/h", CLAUDE_CODE_OAUTH_TOKEN: "t" }, provider: {} },
		).catch(() => {}); // the snapshot of an empty payload may throw; only the options matter here
		assert.deepEqual(queryInput.options.env, { HOME: "/h", CLAUDE_CONFIG_DIR: dirB });
	});

	it("a named account's child env keeps pointing at its folder even if the folder is gone", () => {
		const env = acc.accountEnv({ HOME: "/h" }, { id: "b1", name: "b", configDir: "/nonexistent/accounts/b1" });
		assert.equal(env.CLAUDE_CONFIG_DIR, "/nonexistent/accounts/b1", "never falls back to another login");
	});

	it("names the signed-out account in Claude Code's not-logged-in error", () => {
		acc.setActiveAccount({ id: "b1", name: "work", configDir: "/tmp/accounts/b1" });
		const text = __test.resultErrorText({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" });
		assert.equal(text, 'Claude account "work" is signed out. /claude-account to sign in again.');
	});

	it("leaves other result errors unchanged", () => {
		const text = __test.resultErrorText({ type: "result", subtype: "success", is_error: true, result: "API Error: 500" });
		assert.equal(text, "API Error: 500");
	});
});

describe("usage meter follows the account", () => {
	afterEach(() => __test.setInlineUsageSnapshot(undefined));

	it("uses the last turn's snapshot only while the same account is active", () => {
		const snapshot = { version: 1, provider: "claude", complete: true, windows: [] };
		__test.setInlineUsageSnapshot(snapshot);
		assert.equal(__test.cachedUsageForActiveAccount(), snapshot, "same account: reuse");
		acc.setActiveAccount({ id: "b1", name: "b", configDir: "/tmp/accounts/b1" });
		assert.equal(__test.cachedUsageForActiveAccount(), undefined, "after a switch: refresh instead");
		acc.setActiveAccount(acc.LAUNCH_ACCOUNT);
		assert.equal(__test.cachedUsageForActiveAccount(), snapshot, "back on the first account: its snapshot again");
	});

	it("a rate_limit_event is attributed to the account the query started under, not whichever is active when it arrives", async () => {
		const { QueryContext } = await import("../src/query-state.js");
		const accountA = { id: "a1", name: "a", configDir: "/tmp/accounts/a1" };
		const accountB = { id: "b1", name: "b", configDir: "/tmp/accounts/b1" };
		acc.setActiveAccount(accountA);
		const c = new QueryContext();
		c.currentPiStream = { push() {}, end() {} };
		c.resetTurnState({ api: "claude-bridge", provider: "claude-bridge", id: "claude-fable-5-1" });
		c.account = accountA; // what the provider path stamps at query start

		// The query is mid-flight when the user switches to B.
		acc.setActiveAccount(accountB);

		async function* sdkMessages() {
			yield {
				type: "rate_limit_event",
				rate_limit_info: {
					status: "allowed",
					isUsingOverage: false,
					rateLimitType: "five_hour",
					unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1_800_000_000 } },
				},
			};
		}
		await __test.consumeQuery(
			sdkMessages(),
			new Map(),
			{ api: "claude-bridge", provider: "claude-bridge", id: "claude-fable-5-1" },
			() => false,
			c,
		);

		// B is active now, so B's meter must not see A's snapshot.
		assert.equal(__test.cachedUsageForActiveAccount(), undefined);
		acc.setActiveAccount(accountA);
		const snapshot = __test.cachedUsageForActiveAccount();
		assert.ok(snapshot, "A's snapshot is cached under A");
		assert.equal(snapshot.account.id, accountA.id);
	});
});
