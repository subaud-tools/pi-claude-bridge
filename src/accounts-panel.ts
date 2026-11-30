// The panel a bare /claude-account opens: one row per account, "+ Add account",
// the selected row's description, one message line, and a key-hint footer.
// Signing in shows Claude's sign-in link and a field for the code its page
// gives, so it works where no browser opens on this machine.
import { Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { LAUNCH_ID, type Account } from "./accounts.js";
import type { AccountService, OnSigninStart, Result, SigninOutcome } from "./account-service.js";
import { BOX_WIDTH, PADDING, renderBox, type PanelTheme } from "./panel-box.js";
import type { AuthStatus, SigninRun } from "./signin.js";

type PanelService = Pick<AccountService, "load" | "active" | "switchTo" | "switchAll" | "setDefault" | "rename" | "remove" | "add" | "signInAgain">;

export interface AccountsPanelOptions {
	service: PanelService;
	readStatus(account: Account): Promise<AuthStatus>;
	theme: PanelTheme;
	/** force: redraw the whole screen, for when the panel's height changes. */
	requestRender(force?: boolean): void;
	onClose(): void;
	/** Open straight at the signing-in screen for a new account of this name. */
	startAdd?: string;
	/** Put text on the clipboard; defaults to an OSC 52 copy, which reaches a
	 *  browser terminal's device through tmux (billet sets set-clipboard on). */
	copy?(text: string): void;
}

function osc52(text: string): void {
	process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
}

type Mode = "list" | "name" | "rename" | "confirmRemove" | "signingIn";

const INNER = BOX_WIDTH - 2 - PADDING * 2;
const NAME_WIDTH = 11;
const DEFAULT_TAG = " default";
const HELP_LINES = 3;
// Lines kept for the sign-in link: a real one wraps to about ten, and the screen
// keeps one height from "getting the sign-in link…" through a new link after a
// code Claude turned down.
const LINK_LINES = 12;
const FOOTERS: Record<Mode, string> = {
	list: "j k move · space use · a all · d default · q close",
	name: "enter save · esc back",
	rename: "enter save · esc back",
	confirmRemove: "y remove · any other key keeps it",
	signingIn: "enter send code · c copy link · q cancel",
};
const OPEN_LINK = "Open this link on any device signed in to the account you want:";
const PASTE_CODE = "If Claude's page shows a code, paste it here and press enter:";

// The link cut to the box, every piece an OSC 8 hyperlink to the whole link, so
// a terminal that follows hyperlinks opens it from any of its lines.
const linkLines = (url: string): string[] => {
	const lines: string[] = [];
	for (let i = 0; i < url.length; i += INNER) lines.push(`\x1b]8;;${url}\x07${url.slice(i, i + INNER)}\x1b]8;;\x07`);
	return lines;
};

const plan = (type?: string) => (type ? type[0]!.toUpperCase() + type.slice(1) : undefined);

export class AccountsPanel implements Component {
	#o: AccountsPanelOptions;
	#mode: Mode = "list";
	#selected = 0;
	#accounts: Account[] = [];
	#defaultId = LAUNCH_ID;
	#status = new Map<string, AuthStatus | "loading">();
	#message: { kind: "ok" | "error"; text: string } | undefined;
	#input: Input | undefined;
	#target: Account | undefined;
	#signin: SigninRun | undefined;
	#signinName = "";
	#link: string | undefined;
	#checking = false;
	#pending: Promise<void> = Promise.resolve();

	constructor(options: AccountsPanelOptions) {
		this.#o = options;
		this.#reload();
		this.#loadStatuses(this.#accounts);
		if (options.startAdd !== undefined) {
			this.#selected = this.#accounts.length;
			this.#track(this.#add(options.startAdd));
		}
	}

	/** Resolves once every action started so far has finished. */
	idle(): Promise<void> {
		return this.#pending;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const { theme } = this.#o;
		const body: string[] = [];
		if (this.#mode === "list") {
			this.#accounts.forEach((account, index) => body.push(this.#row(account, index)));
			const onAdd = this.#selected === this.#accounts.length;
			body.push(`${onAdd ? theme.fg("accent", "→ ") : "  "}${theme.fg(onAdd ? "accent" : "text", "+ Add account")}`);
			body.push("");
			for (const line of wrapTextWithAnsi(this.#help(), INNER).slice(0, HELP_LINES)) body.push(theme.fg("dim", line));
		} else if (this.#mode === "name" || this.#mode === "rename") {
			body.push(theme.fg("dim", this.#mode === "name" ? "Name for the new account (a-z, 0-9, -)" : `New name for ${this.#target?.name}`));
			body.push(theme.fg("accent", this.#input?.render(INNER)[0] ?? ""));
		} else if (this.#mode === "confirmRemove") {
			for (const line of wrapTextWithAnsi(this.#removePrompt(), INNER)) body.push(theme.fg("warning", line));
		} else {
			body.push(theme.fg("accent", `Sign in ${this.#signinName}`), "");
			for (const line of wrapTextWithAnsi(OPEN_LINK, INNER)) body.push(theme.fg("dim", line));
			const link = this.#link ? linkLines(this.#link).map((line) => theme.fg("accent", line)) : [theme.fg("dim", "getting the sign-in link…")];
			body.push(...link);
			for (let i = link.length; i < LINK_LINES; i++) body.push("");
			body.push("");
			for (const line of wrapTextWithAnsi(PASTE_CODE, INNER)) body.push(theme.fg("dim", line));
			body.push(this.#checking ? theme.fg("dim", "checking the code…") : theme.fg("accent", this.#input?.render(INNER)[0] ?? ""));
		}
		// One height for every mode but signing in, so the centered overlay never
		// jumps: the rows, "+ Add account", a blank, the description, a blank.
		// Signing in needs room for the link, and keeps its own height throughout.
		const height = Math.max(this.#accounts.length + 1 + 1 + HELP_LINES + 1, this.#mode === "signingIn" ? body.length : 0);
		while (body.length < height) body.push("");
		body.length = height;
		body.push(...this.#messageLines());
		return renderBox({ title: "🔑 claude · accounts", body, footer: FOOTERS[this.#mode], width, theme });
	}

	handleInput(data: string): void {
		const escape = matchesKey(data, "escape") || matchesKey(data, "ctrl+c");
		if (this.#mode === "name" || this.#mode === "rename") {
			this.#input?.handleInput(data);
			this.#o.requestRender();
			return;
		}
		if (this.#mode === "signingIn") {
			// q cancels and c copies the link unless they are part of a code being typed.
			const empty = this.#checking || !this.#input?.getValue();
			if (escape || (data === "q" && empty)) this.#signin?.cancel();
			else if (data === "c" && empty) {
				if (this.#link) {
					(this.#o.copy ?? osc52)(this.#link);
					this.#message = { kind: "ok", text: "Link copied: paste it into your browser." };
				}
			} else if (!this.#checking) this.#input?.handleInput(data);
			this.#o.requestRender();
			return;
		}
		if (this.#mode === "confirmRemove") {
			const target = this.#target!;
			this.#mode = "list";
			if (data === "y" || data === "Y") this.#track(this.#remove(target));
			else this.#message = { kind: "ok", text: `Kept ${target.name}.` };
			this.#o.requestRender();
			return;
		}
		if (escape || data === "q") {
			this.#o.onClose();
			return;
		}
		const count = this.#accounts.length + 1;
		const account = this.#accounts[this.#selected];
		if (matchesKey(data, "up") || data === "k") {
			this.#selected = (this.#selected + count - 1) % count;
			this.#message = undefined;
		} else if (matchesKey(data, "down") || data === "j") {
			this.#selected = (this.#selected + 1) % count;
			this.#message = undefined;
		} else if (matchesKey(data, "enter") || data === "\n" || data === " ") {
			if (account) this.#use(account);
			else this.#openInput("name", "");
		} else if (data === "a" && account) {
			this.#show(this.#o.service.switchAll(account.name), `Switched every open session to ${account.name} (next turn).`);
		} else if (data === "d" && account) {
			this.#show(this.#o.service.setDefault(account.name), `New sessions start on ${account.name}.`);
		} else if (data === "r" && account) {
			this.#target = account;
			this.#openInput("rename", account.name);
		} else if (data === "x" && account) {
			if (account.id === LAUNCH_ID) this.#message = { kind: "error", text: "The login pi started with can't be removed; rename it instead." };
			else { this.#target = account; this.#mode = "confirmRemove"; }
		} else {
			return;
		}
		this.#o.requestRender();
	}

	#row(account: Account, index: number): string {
		const { theme } = this.#o;
		const selected = index === this.#selected;
		const pointer = selected ? theme.fg("accent", "→ ") : "  ";
		const name = truncateToWidth(account.name, NAME_WIDTH, "…");
		const namePadded = name + " ".repeat(Math.max(0, NAME_WIDTH - visibleWidth(name)));
		const mark = account.id === this.#o.service.active().id ? theme.fg("accent", "●  ") : "   ";
		const status = this.#status.get(account.id);
		const signedOut = status !== undefined && status !== "loading" && !status.loggedIn;
		const text = status === undefined || status === "loading"
			? "…"
			: status.loggedIn ? [status.email, plan(status.subscriptionType)].filter(Boolean).join(" · ") : "signed out";
		// The detail takes what the row has left, so a long email only gives way
		// to the default tag on the one row that carries it.
		const isDefault = account.id === this.#defaultId;
		const detailWidth = INNER - 2 - NAME_WIDTH - 3 - (isDefault ? DEFAULT_TAG.length : 0);
		const detail = truncateToWidth(text, detailWidth, "…");
		const detailPadded = isDefault ? detail + " ".repeat(Math.max(0, detailWidth - visibleWidth(detail))) : detail;
		const tag = isDefault ? theme.fg("muted", DEFAULT_TAG) : "";
		return `${pointer}${theme.fg(selected ? "accent" : "text", namePadded)}${mark}${theme.fg(signedOut ? "warning" : "dim", detailPadded)}${tag}`;
	}

	#help(): string {
		const account = this.#accounts[this.#selected];
		if (!account) return "Sign in another Claude account: open the link shown on any device and paste back the code. The link signs claude.ai out first.";
		const status = this.#status.get(account.id);
		if (status && status !== "loading" && !status.loggedIn) return "Signed out. Space signs this account in again.";
		return `This session uses ${this.#o.service.active().name}. Enter switches this session; a switches every session; d sets default; r renames; x removes.`;
	}

	#removePrompt(): string {
		const target = this.#target!;
		const fallback = this.#accounts.find((a) => a.id === (this.#defaultId === target.id ? LAUNCH_ID : this.#defaultId));
		const moves = target.id === this.#o.service.active().id ? ` This session moves to ${fallback?.name ?? "default"}.` : "";
		return `Remove ${target.name}? This signs it out and deletes its folder.${moves} y/N`;
	}

	// Always two lines, so the box height never changes; a longer message is cut.
	#messageLines(): string[] {
		const { theme } = this.#o;
		if (!this.#message) return ["", ""];
		const { kind, text } = this.#message;
		const lines = wrapTextWithAnsi(`${kind === "ok" ? "✓" : "✗"} ${text}`, INNER).slice(0, 2);
		while (lines.length < 2) lines.push("");
		return lines.map((line) => (line ? theme.fg(kind === "ok" ? "success" : "error", line) : ""));
	}

	#use(account: Account): void {
		const status = this.#status.get(account.id);
		if (status && status !== "loading" && !status.loggedIn) {
			this.#track(this.#signInAgain(account));
			return;
		}
		if (account.id === this.#o.service.active().id) {
			this.#message = { kind: "ok", text: `Already using ${account.name}.` };
			return;
		}
		this.#show(this.#o.service.switchTo(account.name), `Switched to ${account.name} (next turn).`);
	}

	#openInput(mode: "name" | "rename", value: string): void {
		const input = new Input();
		input.setValue(value);
		// setValue leaves the cursor at the start; editing a name starts at its end.
		input.handleInput("\x05");
		input.onSubmit = (text) => this.#submit(text.trim());
		input.onEscape = () => {
			this.#mode = "list";
			this.#input = undefined;
			this.#o.requestRender();
		};
		this.#input = input;
		this.#mode = mode;
		this.#message = undefined;
	}

	#submit(text: string): void {
		if (this.#mode === "name") {
			this.#mode = "list";
			this.#input = undefined;
			this.#track(this.#add(text));
			return;
		}
		const result = this.#o.service.rename(this.#target!.name, text);
		if (!result.ok) {
			this.#message = { kind: "error", text: result.reason };
		} else {
			this.#mode = "list";
			this.#input = undefined;
			this.#reload();
			this.#message = { kind: "ok", text: `Renamed to ${text}.` };
		}
		this.#o.requestRender();
	}

	async #add(name: string): Promise<void> {
		const result = await this.#o.service.add(name, this.#waitOn(name));
		this.#endWait();
		this.#reload();
		if (result.ok) {
			this.#loadStatuses([result.value.account]);
			this.#selected = Math.max(0, this.#accounts.findIndex((a) => a.id === result.value.account.id));
		}
		this.#message = this.#signinMessage(name, result);
	}

	async #signInAgain(account: Account): Promise<void> {
		const result = await this.#o.service.signInAgain(account.name, this.#waitOn(account.name));
		this.#endWait();
		if (result.ok) this.#status.set(account.id, result.value.status);
		this.#message = this.#signinMessage(account.name, result);
	}

	#signinMessage(name: string, result: Result<SigninOutcome>): { kind: "ok" | "error"; text: string } {
		if (!result.ok) return result.reason === "cancelled" ? { kind: "ok", text: "Sign-in cancelled." } : { kind: "error", text: result.reason };
		const as = result.value.status.email ? ` as ${result.value.status.email}` : "";
		// Said only when the browser opened here and missed the sign-out step.
		const note = result.value.opened && !result.value.rewritten ? " The browser opened without the sign-out step." : "";
		return { kind: "ok", text: `Signed in ${name}${as}.${note}` };
	}

	async #remove(target: Account): Promise<void> {
		const result = await this.#o.service.remove(target.name);
		this.#reload();
		this.#message = result.ok
			? { kind: "ok", text: `Removed ${target.name}.${result.value.switchedTo ? ` This session now uses ${result.value.switchedTo.name}.` : ""}${result.value.keptFolder ? ` Its folder was kept: ${result.value.keptFolder}` : ""}` }
			: { kind: "error", text: result.reason };
	}

	/** Shows the signing-in screen for each run of `name`'s sign-in. */
	#waitOn(name: string): OnSigninStart {
		return (run, rejected) => {
			this.#signin = run;
			this.#signinName = name;
			this.#link = undefined;
			this.#checking = false;
			this.#mode = "signingIn";
			this.#message = rejected ? { kind: "error", text: `Claude didn't accept that code: ${rejected}. Open the new link for a new one.` } : undefined;
			const input = new Input();
			input.onSubmit = (text) => {
				const code = text.trim();
				if (!code) return;
				run.sendCode(code);
				this.#checking = true;
				this.#o.requestRender();
			};
			this.#input = input;
			run.onLink((url) => {
				if (this.#signin !== run) return;
				this.#link = url;
				this.#o.requestRender(true);
			});
			run.onReply((text) => {
				if (this.#signin !== run) return;
				this.#checking = false;
				input.setValue("");
				this.#message = { kind: "error", text };
				this.#o.requestRender();
			});
			// The panel grows for the link: redraw it whole, so no stale rows are left.
			this.#o.requestRender(true);
		};
	}

	#endWait(): void {
		this.#signin = undefined;
		this.#input = undefined;
		this.#link = undefined;
		this.#checking = false;
		this.#mode = "list";
	}

	#show(result: Result<unknown>, text: string): void {
		this.#message = result.ok ? { kind: "ok", text } : { kind: "error", text: result.reason };
		this.#reload();
	}

	#reload(): void {
		const { registry, problem } = this.#o.service.load();
		this.#accounts = registry.accounts;
		this.#defaultId = registry.default;
		if (problem) this.#message = { kind: "error", text: problem };
		this.#selected = Math.min(this.#selected, this.#accounts.length);
	}

	#loadStatuses(accounts: Account[]): void {
		for (const account of accounts) this.#status.set(account.id, "loading");
		this.#track(Promise.all(accounts.map(async (account) => {
			this.#status.set(account.id, await this.#o.readStatus(account));
			this.#o.requestRender();
		})).then(() => {}));
	}

	#track(work: Promise<void>): void {
		const settled = work.catch(() => {
			this.#message = { kind: "error", text: "Something went wrong; nothing was changed." };
		}).finally(() => this.#o.requestRender(true));
		this.#pending = Promise.all([this.#pending, settled]).then(() => {});
	}
}
