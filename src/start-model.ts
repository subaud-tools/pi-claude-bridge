// pi follows settings' defaultProvider only when defaultModel is set too. With just
// "defaultProvider": "claude-bridge", a new session goes to whichever provider has a
// key or profile in the environment (ANTHROPIC_API_KEY, AWS_PROFILE). Here such a
// session moves to the bridge, unless the person chose a model.

import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { accountState } from "./accounts.js";

const PROVIDER_ID = "claude-bridge";
const MODEL_FLAGS = ["--model", "--models", "--provider"];
// custom_message is left out: extensions add those to a session nobody has used yet.
const CONVERSATION = new Set(["message", "compaction", "branch_summary"]);

function namedOnCommandLine(argv: string[]): boolean {
	const end = argv.indexOf("--");
	return (end === -1 ? argv : argv.slice(0, end)).some((arg) => MODEL_FLAGS.includes(arg));
}

/** The bridge model to move a starting session to, or undefined to leave it as it is. */
function startModel(pi: ExtensionAPI, event: SessionStartEvent, ctx: ExtensionContext): ExtensionContext["model"] {
	// pi doesn't tell extensions whether a session was given its model. In pi itself the
	// command line says so; another program using pi's SDK is left alone, and so is a
	// later "startup", which is an in-process subagent session.
	if (process.title !== "pi" || namedOnCommandLine(process.argv.slice(2))) return undefined;
	if (event.reason === "reload" || (event.reason === "startup" && accountState().restored)) return undefined;
	const settings = pi.getSettings();
	if (settings.defaultProvider !== PROVIDER_ID || settings.defaultModel) return undefined;
	if (ctx.model?.provider === PROVIDER_ID || ctx.scopedModels.length > 0) return undefined;

	const branch = ctx.sessionManager.getBranch();
	if (branch.some((entry) => CONVERSATION.has(entry.type))) return undefined;
	const available = ctx.modelRegistry.getAvailable().filter((model) => model.provider === PROVIDER_ID);
	// The last model_change is pi's own pick for this start. One before it is the model
	// the session had (forked at its first message) or that another extension replaced.
	const before = branch.filter((entry) => entry.type === "model_change").at(-2);
	if (!before) return available[0];
	return before.provider === PROVIDER_ID ? available.find((model) => model.id === before.modelId) : undefined;
}

/** Register before registerAccounts: its session_start marks the top-level session as started. */
export function registerStartModel(pi: ExtensionAPI): void {
	pi.on("session_start", async (event, ctx) => {
		const model = startModel(pi, event, ctx);
		// For this session only: pi.setModel doesn't write settings.json.
		if (model) await pi.setModel(model);
	});
}
