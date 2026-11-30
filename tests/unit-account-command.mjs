/**
 * /claude-account wiring: session restore, subcommands, footer status, completions.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const acc = await import("../src/accounts.js");
const { registerAccounts, accountCompletions, STATUS_KEY, resetSwitchAllForTest } = await import("../src/account-command.js");
const bc = await import("../src/account-broadcast.js");

let root;
const WORK = () => ({ id: "a1b2c3d4", name: "work", configDir: join(root, "accounts", "a1b2c3d4") });

const plain = { fg: (_c, t) => t, bold: (t) => t };

function harness({ accounts = [WORK()], defaultId = "launch", startSignin } = {}) {
	acc.saveRegistry(root, { version: 1, default: defaultId, accounts: [{ ...acc.LAUNCH_ACCOUNT }, ...accounts] });
	const handlers = new Map(), entries = [], commands = new Map(), notes = [], statuses = [], panels = [];
	const pi = {
		on: (event, h) => handlers.set(event, [...(handlers.get(event) ?? []), h]),
		registerCommand: (name, options) => commands.set(name, options),
		appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
	};
	registerAccounts(pi, {
		root,
		readStatus: async (a) => ({ loggedIn: true, email: `${a.name}@x.io`, subscriptionType: "max" }),
		startSignin: startSignin ?? (() => ({ done: Promise.resolve({ ok: true, rewritten: true, opened: true }), cancel() {}, onLink() {}, sendCode() {} })),
		signOut: async () => {},
	});
	const ui = {
		notify: (text, kind) => notes.push([kind, text]),
		setStatus: (key, text) => statuses.push([key, text]),
		confirm: async () => true,
		// Builds the component as pi would, so a test can look at the panel it opened.
		custom: async (factory) => {
			notes.push(["custom", "panel"]);
			panels.push(factory({ requestRender() {} }, plain, undefined, () => {}));
		},
	};
	const ctx = (over = {}) => ({ ui, mode: "tui", hasUI: true, model: { baseUrl: "claude-bridge" }, sessionManager: { getBranch: () => entries }, ...over });
	const emit = async (event, e, c) => { for (const h of handlers.get(event) ?? []) await h(e, c); };
	const run = (args, c = ctx()) => commands.get("claude-account").handler(args, c);
	return { entries, commands, notes, statuses, panels, ctx, emit, run };
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "account-command-")); });
afterEach(() => { resetSwitchAllForTest(); rmSync(root, { recursive: true, force: true }); acc.resetAccountStateForTest(); });

describe("session restore", () => {
	it("a new session starts on the default account", async () => {
		const h = harness({ defaultId: "a1b2c3d4" });
		await h.emit("session_start", { reason: "startup" }, h.ctx());
		assert.equal(acc.getActiveAccount().name, "work");
	});

	it("a resumed session goes back to its account", async () => {
		const h = harness();
		h.entries.push({ type: "custom", customType: acc.ACCOUNT_ENTRY_TYPE, data: { id: "a1b2c3d4", name: "work" } });
		await h.emit("session_start", { reason: "resume" }, h.ctx());
		assert.equal(acc.getActiveAccount().name, "work");
	});

	it("warns when the session's account was removed", async () => {
		const h = harness();
		h.entries.push({ type: "custom", customType: acc.ACCOUNT_ENTRY_TYPE, data: { id: "deadbeef", name: "old" } });
		await h.emit("session_start", { reason: "resume" }, h.ctx());
		assert.deepEqual(h.notes, [["warning", 'Account "old" no longer exists; using default.']]);
	});

	it("a later startup is a subagent session and leaves the account alone", async () => {
		const h = harness();
		await h.emit("session_start", { reason: "startup" }, h.ctx());
		acc.setActiveAccount(acc.byName(acc.loadRegistry(root).registry, "work"));
		await h.emit("session_start", { reason: "startup" }, h.ctx({ sessionManager: { getBranch: () => [] } }));
		assert.equal(acc.getActiveAccount().name, "work");
	});

	it("survives a host context without a session manager or UI", async () => {
		const h = harness();
		await h.emit("session_start", {}, { modelRegistry: {} });
		assert.equal(acc.getActiveAccount().id, "launch");
	});
});

describe("subcommands", () => {
	it("<name> switches, records the account in the session and shows it in the footer", async () => {
		const h = harness();
		await h.emit("session_start", { reason: "startup" }, h.ctx());
		await h.run("work");
		assert.equal(acc.getActiveAccount().name, "work");
		assert.deepEqual(h.entries.at(-1).data, { id: "a1b2c3d4", name: "work" });
		assert.deepEqual(h.statuses.at(-1), [STATUS_KEY, "claude: work"]);
		assert.deepEqual(h.notes.at(-1), ["info", "This session now uses work (from the next turn)."]);
	});

	it("use <name> switches too, and 'default' alone means the account named default", async () => {
		const h = harness();
		await h.run("use work");
		assert.equal(acc.getActiveAccount().name, "work");
		await h.run("default");
		assert.equal(acc.getActiveAccount().id, "launch");
	});

	it("default <name> sets the default", async () => {
		const h = harness();
		await h.run("default work");
		assert.equal(acc.loadRegistry(root).registry.default, "a1b2c3d4");
	});

	it("add <name> in the TUI opens the panel at the signing-in screen for it", async () => {
		let link;
		const h = harness({ accounts: [], startSignin: (a) => ({ done: new Promise(() => {}), cancel() {}, onLink(fn) { link = fn; }, sendCode() {}, account: a }) });
		await h.run("add personal");
		assert.deepEqual(h.notes.at(-1), ["custom", "panel"]);
		const screen = () => h.panels[0].render(100).join("\n");
		assert.match(screen(), /Sign in personal/);
		assert.match(screen(), /enter send code · c copy link · q cancel/);
		link("https://claude.ai/logout?returnTo=x");
		assert.match(screen(), /https:\/\/claude\.ai\/logout\?returnTo=x/);
	});

	it("add with a name the service would turn down says why, without opening the panel", async () => {
		const h = harness();
		await h.run("add work");
		assert.equal(h.notes.at(-1)[0], "warning");
		assert.match(h.notes.at(-1)[1], /^Not added: .*already exists/);
		assert.deepEqual(h.panels, []);
	});

	it("add outside the TUI says to run it in the TUI", async () => {
		let started = false;
		const h = harness({ accounts: [], startSignin: () => { started = true; } });
		await h.run("add personal", h.ctx({ mode: "rpc" }));
		assert.equal(h.notes.at(-1)[0], "warning");
		assert.match(h.notes.at(-1)[1], /TUI/);
		assert.equal(started, false);
	});

	it("list prints each account with the active marker, login and default", async () => {
		const h = harness({ defaultId: "a1b2c3d4" });
		await h.run("list");
		assert.deepEqual(h.notes.at(-1), ["info", "● default  default@x.io · max\n  work  work@x.io · max  (default)"]);
	});

	it("a bare command opens the panel in the TUI and lists otherwise", async () => {
		const h = harness();
		await h.run("");
		assert.deepEqual(h.notes.at(-1), ["custom", "panel"]);
		await h.run("", h.ctx({ mode: "rpc" }));
		assert.match(h.notes.at(-1)[1], /work/);
	});

	it("remove needs a UI to confirm", async () => {
		const h = harness();
		await h.run("remove work", h.ctx({ hasUI: false }));
		assert.equal(h.notes.at(-1)[0], "warning");
		assert.ok(acc.byName(acc.loadRegistry(root).registry, "work"), "not removed");
	});

	it("unknown names say so", async () => {
		const h = harness();
		await h.run("nope");
		assert.deepEqual(h.notes.at(-1), ["warning", 'No account named "nope".']);
	});
});

describe("footer status", () => {
	it("is hidden with a single account and when a non-bridge model is active", async () => {
		const single = harness({ accounts: [] });
		await single.emit("session_start", { reason: "startup" }, single.ctx());
		assert.deepEqual(single.statuses.at(-1), [STATUS_KEY, undefined]);
		acc.resetAccountStateForTest();
		const h = harness();
		await h.emit("session_start", { reason: "startup" }, h.ctx());
		assert.deepEqual(h.statuses.at(-1), [STATUS_KEY, "claude: default"]);
		await h.emit("model_select", { model: { baseUrl: "https://api.openai.com" } }, h.ctx());
		assert.deepEqual(h.statuses.at(-1), [STATUS_KEY, undefined]);
	});
});

describe("completions", () => {
	const accounts = [acc.LAUNCH_ACCOUNT, { id: "a1", name: "work", configDir: "/x" }];
	it("offers subcommands and account names for the first word", () => {
		assert.deepEqual(accountCompletions("w", accounts).map((i) => i.value), ["work"]);
		assert.ok(accountCompletions("", accounts).some((i) => i.value === "add"));
	});
	it("offers account names after default, remove and use, as the whole argument", () => {
		assert.deepEqual(accountCompletions("remove w", accounts).map((i) => i.value), ["remove work"]);
		assert.equal(accountCompletions("add x", accounts), null);
	});
	it("offers all and rename, and account names after them", () => {
		const first = accountCompletions("", accounts).map((i) => i.value);
		assert.ok(first.includes("all") && first.includes("rename"));
		assert.deepEqual(accountCompletions("all w", accounts).map((i) => i.value), ["all work"]);
		assert.deepEqual(accountCompletions("rename w", accounts).map((i) => i.value), ["rename work"]);
	});
});

describe("rename subcommand", () => {
	it("rename <old> <new> renames the account, keeping its id", async () => {
		const h = harness();
		await h.run("rename work job");
		const renamed = acc.byId(acc.loadRegistry(root).registry, "a1b2c3d4");
		assert.equal(renamed.name, "job");
		assert.deepEqual(h.notes.at(-1), ["info", "Renamed work to job."]);
	});
	it("needs both names", async () => {
		const h = harness();
		await h.run("rename work");
		assert.equal(h.notes.at(-1)[0], "warning");
		assert.equal(acc.byName(acc.loadRegistry(root).registry, "work").id, "a1b2c3d4");
	});
	it("reports a rejected new name", async () => {
		const h = harness();
		await h.run("rename work default");
		assert.match(h.notes.at(-1)[1], /already exists/);
	});
});

describe("use in all sessions", () => {
	it("all <name> switches this session and tells the others, without changing the default", async () => {
		const h = harness();
		await h.emit("session_start", { reason: "startup" }, h.ctx());
		await h.run("all work");
		assert.equal(acc.getActiveAccount().name, "work");
		assert.deepEqual(h.entries.at(-1).data, { id: "a1b2c3d4", name: "work" });
		const notice = bc.readSwitchAll(root);
		assert.equal(notice.id, "a1b2c3d4");
		assert.equal(notice.pid, process.pid);
		assert.equal(acc.loadRegistry(root).registry.default, "launch", "switching everyone is not setting the default");
		assert.deepEqual(h.notes.at(-1), ["info", "This session and every open session now use work (from the next turn)."]);
	});

	it("all with an unknown name changes nothing", async () => {
		const h = harness();
		await h.run("all nope");
		assert.deepEqual(h.notes.at(-1), ["warning", 'No account named "nope".']);
		assert.equal(bc.readSwitchAll(root), undefined);
	});

	it("another pane's notice switches this session at the next turn", async () => {
		const h = harness();
		await h.emit("session_start", { reason: "startup" }, h.ctx());
		bc.writeSwitchAll(root, WORK(), 1);
		await h.emit("turn_start", {}, h.ctx());
		assert.equal(acc.getActiveAccount().name, "work");
		assert.deepEqual(h.entries.at(-1).data, { id: "a1b2c3d4", name: "work" }, "recorded, so resume keeps it");
		assert.deepEqual(h.statuses.at(-1), [STATUS_KEY, "claude: work"]);
		assert.deepEqual(h.notes.at(-1), ["info", "Switched to work from another pane (from the next turn)."]);
	});

	it("applies the notice once", async () => {
		const h = harness();
		await h.emit("session_start", { reason: "startup" }, h.ctx());
		bc.writeSwitchAll(root, WORK(), 1);
		await h.emit("turn_start", {}, h.ctx());
		const count = h.entries.length;
		await h.emit("turn_start", {}, h.ctx());
		assert.equal(h.entries.length, count);
	});

	it("a notice from before the session started is never applied", async () => {
		const h = harness();
		bc.writeSwitchAll(root, WORK(), 1);
		await h.emit("session_start", { reason: "startup" }, h.ctx());
		await h.emit("turn_start", {}, h.ctx());
		assert.equal(acc.getActiveAccount().id, "launch");
	});

	it("a resumed session keeps its own account, not an earlier switch-everyone", async () => {
		const h = harness();
		await h.emit("session_start", { reason: "startup" }, h.ctx());
		bc.writeSwitchAll(root, WORK(), 1);
		await h.emit("session_start", { reason: "resume" }, h.ctx({ sessionManager: { getBranch: () => [] } }));
		await h.emit("turn_start", {}, h.ctx());
		assert.equal(acc.getActiveAccount().id, "launch");
	});

	it("a notice already matching this session's account is silent", async () => {
		const h = harness();
		await h.emit("session_start", { reason: "startup" }, h.ctx());
		bc.writeSwitchAll(root, acc.LAUNCH_ACCOUNT, 1);
		const count = h.entries.length;
		await h.emit("turn_start", {}, h.ctx());
		assert.equal(h.entries.length, count);
		assert.equal(h.notes.length, 0);
	});

	it("a notice for an account this pane cannot find is ignored", async () => {
		const h = harness();
		await h.emit("session_start", { reason: "startup" }, h.ctx());
		bc.writeSwitchAll(root, { id: "deadbeef", name: "gone", configDir: "/x" }, 1);
		await h.emit("turn_start", {}, h.ctx());
		assert.equal(acc.getActiveAccount().id, "launch");
	});

	it("a subagent session in the same process does not apply notices itself", async () => {
		const parent = harness();
		await parent.emit("session_start", { reason: "startup" }, parent.ctx());
		const child = harness();
		await child.emit("session_start", { reason: "startup" }, child.ctx());
		bc.writeSwitchAll(root, WORK(), 1);
		await child.emit("turn_start", {}, child.ctx());
		assert.equal(child.entries.length, 0, "the subagent's session gets no entry");
		await parent.emit("turn_start", {}, parent.ctx());
		assert.deepEqual(parent.entries.at(-1).data, { id: "a1b2c3d4", name: "work" });
	});
});
