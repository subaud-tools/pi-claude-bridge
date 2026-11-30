/**
 * The /claude-account panel, driven by keys against a fake service.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";

const { AccountsPanel } = await import("../src/accounts-panel.js");
const { BOX_WIDTH, renderBox } = await import("../src/panel-box.js");

const plain = { fg: (_c, t) => t, bold: (t) => t };
const ENTER = "\r", ESC = "\x1b", DOWN = "\x1b[B", UP = "\x1b[A";
const LAUNCH = { id: "launch", name: "default", configDir: null };
const LINK = `https://claude.ai/logout?returnTo=${encodeURIComponent("/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference&code_challenge=Xk2q9Lz8wPq0aB3cD4eF5gH6iJ7kL8mN9oP0qR1sT2u&code_challenge_method=S256&state=Yz3w8Kp1mN2bV4cX5zL6kJ7hG8fD9sA0qW1eR2tY3uI")}`;

// A sign-in run the test drives: link() hands the link to the panel, codes holds what it sent.
function fakeRun() {
	const listeners = [];
	const replies = [];
	const run = {
		codes: [], cancelled: false, done: new Promise(() => {}),
		cancel() { run.cancelled = true; run.onCancel?.(); },
		onLink(fn) { listeners.push(fn); },
		onReply(fn) { replies.push(fn); },
		sendCode(code) { run.codes.push(code); },
		link(url = LINK) { for (const fn of listeners) fn(url); },
		reply(text) { for (const fn of replies) fn(text); },
	};
	return run;
}
const WORK = { id: "a1b2c3d4", name: "work", configDir: "/tmp/accounts/a1b2c3d4" };

function fakeService({ accounts = [LAUNCH, WORK], defaultId = "launch", activeId = "launch" } = {}) {
	const state = { registry: { version: 1, default: defaultId, accounts: accounts.map((a) => ({ ...a })) }, active: null, calls: [] };
	state.active = state.registry.accounts.find((a) => a.id === activeId);
	const find = (name) => state.registry.accounts.find((a) => a.name === name);
	state.service = {
		load: () => ({ registry: structuredClone(state.registry) }),
		active: () => state.active,
		switchTo(name) { state.calls.push(["switchTo", name]); state.active = find(name); return { ok: true, value: state.active }; },
		switchAll(name) { state.calls.push(["switchAll", name]); state.active = find(name); return { ok: true, value: state.active }; },
		setDefault(name) { state.calls.push(["setDefault", name]); state.registry.default = find(name).id; return { ok: true, value: find(name) }; },
		rename(name, next) { state.calls.push(["rename", name, next]); if (next === "bad!") return { ok: false, reason: "Not renamed: bad name." }; find(name).name = next; return { ok: true, value: find(next) }; },
		async remove(name) { state.calls.push(["remove", name]); state.registry.accounts = state.registry.accounts.filter((a) => a.name !== name); return { ok: true, value: {} }; },
		add: async () => ({ ok: false, reason: "not stubbed" }),
		signInAgain: async () => ({ ok: false, reason: "not stubbed" }),
	};
	return state;
}

async function open(state, statuses = {}, extra = {}) {
	let closed = false;
	const panel = new AccountsPanel({
		service: state.service,
		readStatus: async (a) => statuses[a.id] ?? { loggedIn: true, email: `${a.name}@example.com`, subscriptionType: "max" },
		theme: plain,
		requestRender: () => {},
		onClose: () => { closed = true; },
		...extra,
	});
	await panel.idle();
	const screen = (width = 100) => panel.render(width).join("\n");
	// The panel's text with the frame removed, lines joined: messages wrap onto two lines.
	const flat = () => panel.render(100).map((l) => l.replace(/^│\s*|\s*│$/g, "")).join(" ").replace(/\s+/g, " ");
	const press = async (...keys) => { for (const k of keys) { panel.handleInput(k); await panel.idle(); } };
	return { panel, screen, flat, press, isClosed: () => closed };
}

describe("frame", () => {
	it("renderBox draws an exact-width rounded frame", () => {
		for (const width of [120, BOX_WIDTH, 40]) {
			const lines = renderBox({ title: "🔑 claude · accounts", body: ["x".repeat(200)], footer: "esc close", width, theme: plain });
			for (const line of lines) assert.equal(visibleWidth(line), Math.min(BOX_WIDTH, width));
			assert.ok(lines[0].startsWith("╭") && lines.at(-1).startsWith("╰"));
		}
	});

	it("every panel line is the box width, and the height is the same in every mode", async () => {
		const state = fakeService();
		const { panel, press } = await open(state);
		const heights = new Set();
		const check = () => {
			const lines = panel.render(120);
			for (const line of lines) assert.equal(visibleWidth(line), BOX_WIDTH, JSON.stringify(line));
			heights.add(lines.length);
		};
		check();
		await press(DOWN, DOWN, ENTER); check();       // name field
		await press(ESC, UP, "r"); check();              // rename field
		await press(ESC, "x"); check();                  // confirm remove
		assert.equal(heights.size, 1, `heights: ${[...heights]}`);
	});
});

describe("rows", () => {
	it("marks the active and default accounts and shows email and plan", async () => {
		const { screen } = await open(fakeService({ defaultId: WORK.id }));
		const text = screen();
		assert.match(text, /→ default\s+●\s+default@example\.com · Max/);
		assert.match(text, /work\s+work@example\.com · Max\s+default/);
		assert.match(text, /\+ Add account/);
		assert.match(text, /j k move · space use · a all · d default · q close/);
	});

	it("shows a signed-out account as signed out", async () => {
		const { screen } = await open(fakeService(), { [WORK.id]: { loggedIn: false } });
		assert.match(screen(), /work\s+signed out/);
	});
});

describe("keys", () => {
	it("enter switches this session", async () => {
		const state = fakeService();
		const { screen, press } = await open(state);
		await press(DOWN, ENTER);
		assert.deepEqual(state.calls, [["switchTo", "work"]]);
		assert.match(screen(), /✓ Switched to work \(next turn\)\./);
	});

	it("enter on a signed-out account signs it in again", async () => {
		const state = fakeService();
		let asked;
		state.service.signInAgain = async (name) => { asked = name; return { ok: true, value: { status: { loggedIn: true, email: "w@x.io" }, rewritten: true } }; };
		const { screen, press } = await open(state, { [WORK.id]: { loggedIn: false } });
		await press(DOWN, ENTER);
		assert.equal(asked, "work");
		assert.match(screen(), /✓ Signed in work as w@x\.io\./);
	});

	it("a switches this session and every open session, without setting the default", async () => {
		const state = fakeService();
		const { flat, press } = await open(state);
		await press(DOWN, "a");
		assert.deepEqual(state.calls, [["switchAll", "work"]]);
		assert.equal(state.registry.default, "launch");
		assert.match(flat(), /Switched every open session to work \(next turn\)\./);
	});

	it("the help line mentions switching every session", async () => {
		const { flat } = await open(fakeService());
		assert.match(flat(), /a switches every session/);
	});

	it("d sets the default", async () => {
		const state = fakeService();
		const { press } = await open(state);
		await press(DOWN, "d");
		assert.deepEqual(state.calls, [["setDefault", "work"]]);
	});

	it("r renames, and a rejected name keeps the field open with the reason", async () => {
		const state = fakeService();
		const { screen, press } = await open(state);
		await press(DOWN, "r", "\x15", ..."bad!", ENTER);
		assert.match(screen(), /✗ Not renamed: bad name\./);
		assert.match(screen(), /enter save · esc back/);
		await press("\x15", ..."job", ENTER);
		assert.deepEqual(state.calls.at(-1), ["rename", "work", "job"]);
		assert.match(screen(), /job/);
	});

	it("x refuses the launch account", async () => {
		const state = fakeService();
		const { flat, press } = await open(state);
		await press("x");
		assert.match(flat(), /can't be removed; rename it instead/);
		assert.deepEqual(state.calls, []);
	});

	it("x asks first, and only y removes", async () => {
		const state = fakeService({ activeId: WORK.id });
		const { screen, press } = await open(state);
		await press(DOWN, "x");
		assert.match(screen(), /Remove work\?/);
		assert.match(screen(), /This session moves to default\./);
		await press("n");
		assert.deepEqual(state.calls, []);
		await press("x", "y");
		assert.deepEqual(state.calls, [["remove", "work"]]);
	});

	it("esc closes", async () => {
		const { press, isClosed } = await open(fakeService());
		await press(ESC);
		assert.equal(isClosed(), true);
	});

	it("q closes", async () => {
		const { press, isClosed } = await open(fakeService());
		await press("q");
		assert.equal(isClosed(), true);
	});

	it("j, k and space move and use without arrows or enter", async () => {
		const state = fakeService();
		const { press } = await open(state);
		await press("j", "j", "k", " ");
		assert.deepEqual(state.calls, [["switchTo", "work"]]);
	});
});

describe("adding an account", () => {
	it("asks for a name, shows the link and a code field, sends the code, then reports the login", async () => {
		const state = fakeService();
		let release;
		const run = fakeRun();
		state.service.add = async (name, onStart) => {
			onStart(run);
			await new Promise((r) => { release = r; });
			return { ok: true, value: { account: { id: "b2", name, configDir: "/tmp/b2" }, status: { loggedIn: true, email: "p@x.io", subscriptionType: "pro" }, rewritten: false, opened: false } };
		};
		const { panel, screen, flat, press } = await open(state);
		await press(DOWN, DOWN, ENTER);
		assert.match(screen(), /Name for the new account/);
		for (const k of "personal") panel.handleInput(k);
		panel.handleInput(ENTER);
		await new Promise((r) => setImmediate(r));
		assert.match(screen(), /Sign in personal/);
		assert.match(screen(), /getting the sign-in link…/);
		assert.match(screen(), /enter send code · c copy link · q cancel/);
		const before = panel.render(120).length;
		run.link();
		const text = screen();
		assert.doesNotMatch(text, /getting the sign-in link/);
		assert.match(flat(), /Open this link on any device signed in to the account you want:/);
		assert.match(flat(), /If Claude's page shows a code, paste it here and press enter:/);
		// The whole link is on the screen, a line at a time, each line a hyperlink to all of it.
		const shown = panel.render(120).filter((l) => l.includes("\x1b]8;;")).map((l) => l.replace(/\x1b\]8;;[^\x07]*\x07/g, "").replace(/^│\s*|\s*│$/g, "")).join("");
		assert.equal(shown, LINK);
		assert.ok(panel.render(120).some((l) => l.includes(`\x1b]8;;${LINK}\x07`)));
		for (const line of panel.render(120)) assert.equal(visibleWidth(line), BOX_WIDTH);
		assert.equal(panel.render(120).length, before, "the screen keeps its height when the link arrives");
		for (const k of [..." abc-123 ", ENTER]) panel.handleInput(k);
		assert.deepEqual(run.codes, ["abc-123"]);
		assert.match(screen(), /checking the code…/);
		release();
		await panel.idle();
		assert.match(screen(), /✓ Signed in personal as p@x\.io\./);
		assert.doesNotMatch(flat(), /without the sign-out step/, "no note where the open stand-in never ran");
		assert.equal(run.cancelled, false);
	});

	it("c copies the link while the code field is empty, and is typed once it isn't", async () => {
		const state = fakeService();
		const run = fakeRun();
		state.service.add = (name, onStart) => new Promise((resolve) => {
			run.onCancel = () => resolve({ ok: false, reason: "cancelled" });
			onStart(run);
		});
		const copied = [];
		const { panel, screen, flat, press } = await open(state, {}, { copy: (text) => copied.push(text) });
		await press(DOWN, DOWN, ENTER);
		for (const k of "work2") panel.handleInput(k);
		panel.handleInput(ENTER);
		await new Promise((r) => setImmediate(r));
		panel.handleInput("c");
		assert.deepEqual(copied, [], "nothing to copy before the link arrives");
		run.link();
		assert.match(screen(), /c copy link/);
		panel.handleInput("c");
		assert.deepEqual(copied, [LINK]);
		assert.match(flat(), /Link copied/);
		panel.handleInput("x");
		panel.handleInput("c");
		assert.deepEqual(copied, [LINK]);
		assert.match(screen(), /xc/);
		await press("\x1b");
	});

	it("when Claude asks again for the code, the field comes back with what it said", async () => {
		const state = fakeService();
		const run = fakeRun();
		state.service.add = (name, onStart) => new Promise((resolve) => {
			run.onCancel = () => resolve({ ok: false, reason: "cancelled" });
			onStart(run);
		});
		const { panel, screen, flat, press } = await open(state);
		await press(DOWN, DOWN, ENTER);
		for (const k of "work2") panel.handleInput(k);
		panel.handleInput(ENTER);
		await new Promise((r) => setImmediate(r));
		run.link();
		for (const k of [..."wrong", ENTER]) panel.handleInput(k);
		assert.match(screen(), /checking the code…/);
		run.reply("That doesn't look like the full code.");
		assert.doesNotMatch(screen(), /checking the code…/);
		assert.match(flat(), /That doesn't look like the full code\./);
		for (const k of [..."good#code", ENTER]) panel.handleInput(k);
		assert.deepEqual(run.codes, ["wrong", "good#code"]);
		await press("\x1b");
	});

	it("q cancels while the code field is empty, and is typed once it isn't", async () => {
		const state = fakeService();
		const run = fakeRun();
		state.service.add = (name, onStart) => new Promise((resolve) => {
			run.onCancel = () => resolve({ ok: false, reason: "cancelled" });
			onStart(run);
		});
		const { panel, screen, press } = await open(state);
		await press(DOWN, DOWN, ENTER);
		for (const k of "work2") panel.handleInput(k);
		panel.handleInput(ENTER);
		await new Promise((r) => setImmediate(r));
		run.link();
		panel.handleInput("x");
		panel.handleInput("q");
		assert.equal(run.cancelled, false);
		assert.match(screen(), /xq/);
		panel.handleInput("\x7f");
		panel.handleInput("\x7f");
		await press("q");
		assert.equal(run.cancelled, true);
		assert.match(screen(), /Sign-in cancelled\./);
	});

	it("a code Claude turns down shows its reason with the new link and an empty field", async () => {
		const state = fakeService();
		const first = fakeRun(), second = fakeRun();
		let release;
		state.service.add = async (name, onStart) => {
			onStart(first);
			await new Promise((r) => { release = r; });
			onStart(second, "OAuth error: Invalid code");
			return new Promise(() => {});
		};
		const { panel, screen, flat, press } = await open(state);
		await press(DOWN, DOWN, ENTER);
		for (const k of "work3") panel.handleInput(k);
		panel.handleInput(ENTER);
		await new Promise((r) => setImmediate(r));
		first.link();
		const height = panel.render(120).length;
		for (const k of "wrong") panel.handleInput(k);
		panel.handleInput(ENTER);
		release();
		await new Promise((r) => setImmediate(r));
		assert.match(flat(), /✗ Claude didn't accept that code: OAuth error: Invalid code/);
		assert.match(screen(), /getting the sign-in link…/);
		assert.doesNotMatch(screen(), /wrong|checking the code/);
		second.link(LINK.replace("Yz3w", "Qq9w"));
		assert.match(flat(), /Qq9w/);
		assert.equal(panel.render(120).length, height);
		for (const k of [..."right", ENTER]) panel.handleInput(k);
		assert.deepEqual(second.codes, ["right"]);
		assert.deepEqual(first.codes, ["wrong"]);
	});

	it("esc while waiting cancels the sign-in", async () => {
		const state = fakeService();
		let finish;
		state.service.add = (name, onStart) => new Promise((resolve) => {
			finish = resolve;
			onStart({ ...fakeRun(), cancel() { resolve({ ok: false, reason: "cancelled" }); } });
		});
		const { panel, screen, press } = await open(state);
		await press(DOWN, DOWN, ENTER);
		for (const k of "work2") panel.handleInput(k);
		panel.handleInput(ENTER);
		await new Promise((r) => setImmediate(r));
		await press(ESC);
		assert.match(screen(), /Sign-in cancelled\./);
		assert.ok(finish);
	});

	it("notes when the browser opened without the sign-out step", async () => {
		const state = fakeService();
		state.service.add = async (name) => ({ ok: true, value: { account: { id: "b2", name, configDir: "/tmp/b2" }, status: { loggedIn: true, email: "p@x.io" }, rewritten: false, opened: true } });
		const { panel, flat, press } = await open(state);
		await press(DOWN, DOWN, ENTER);
		for (const k of "p2") panel.handleInput(k);
		panel.handleInput(ENTER);
		await panel.idle();
		assert.match(flat(), /browser opened without the sign-out step/);
	});
});
