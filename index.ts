/**
 * /enhance <draft>   rewrites the draft and puts the prompt in the editor.
 * /enhanced <draft>  does the same, then sends the prompt.
 * /enhance           with no draft: cancels a run, or loads a prompt that is waiting.
 *
 * A separate read-only `pi -p` process does the rewrite, so nothing it reads
 * enters this session. The rewriting rules are in glm-rules.md.
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

// "provider/model". Without it, the session's current model writes the prompt.
const WRITER_OVERRIDE = process.env.PI_ENHANCE_MODEL;
// GLM 5.3 accepts low, high and max. Pi picks the nearest level a model supports.
const WRITER_THINKING = process.env.PI_ENHANCE_THINKING ?? "low";
const READ_ONLY_TOOLS = "read,grep,find,ls";
const TURN_TIMEOUT_MS = 5 * 60_000;
const MAX_QUESTIONS = 2;
const MAX_CONVERSATION_CHARS = 120_000;
const MAX_STATUS_CHARS = 3_000;
const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];
const WIDGET = "enhance";
// realpath, because an extension folder can be a symlink.
const RULES = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "glm-rules.md");

type Reply =
	| { kind: "prompt"; prompt: string; goal: string; notes: string }
	| { kind: "question"; question: string; options: string[] }
	| { kind: "unusable" };

function tagged(text: string, tag: string): string | undefined {
	// First opening tag to last closing tag, so a prompt may itself mention the tag.
	const open = text.indexOf(`<${tag}>`);
	const close = text.lastIndexOf(`</${tag}>`);
	if (open < 0 || close < open) return undefined;
	return text.slice(open + tag.length + 2, close).trim();
}

export function parseReply(text: string): Reply {
	// Cut the prompt out first: a tag inside it must not be read as part of the reply.
	const prompt = tagged(text, "prompt");
	const outside = prompt === undefined ? text : text.slice(0, text.indexOf("<prompt>"));
	if (prompt) {
		return { kind: "prompt", prompt, goal: tagged(outside, "goal") ?? "", notes: tagged(outside, "notes") ?? "" };
	}
	const lines = (tagged(outside, "question") ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
	const options = lines.filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
	const question = lines.filter((line) => !line.startsWith("- ")).join(" ");
	return question ? { kind: "question", question, options } : { kind: "unusable" };
}

const isGlm = (modelId: string) => /glm/i.test(modelId);

/** The command that starts this same Pi again, for a Node install and for the standalone binary. */
function piCommand(): { command: string; args: string[] } {
	const script = process.argv[1];
	// The standalone binary reports a virtual path that is not an argument.
	const isVirtual = script !== undefined && /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(script);
	if (script && !isVirtual && existsSync(script)) return { command: process.execPath, args: [script] };
	const isRuntime = /^(node|bun)(\.exe)?$/i.test(basename(process.execPath));
	return { command: isRuntime ? "pi" : process.execPath, args: [] };
}

/**
 * The writer runs without extensions, except when one of them supplies its model.
 * Then it loads the same extensions as this session. --tools still limits it to reading.
 */
function extensionArgs(ctx: ExtensionContext, writer: string): string[] {
	const provider = writer.split("/", 1)[0];
	if (!ctx.modelRegistry.getRegisteredProviderIds().includes(provider)) return ["--no-extensions"];
	const own = process.argv.slice(2);
	const args = own.flatMap((arg, i) => {
		if (arg === "--no-extensions" || arg === "-ne") return [arg];
		return (arg === "--extension" || arg === "-e") && own[i + 1] ? ["-e", own[i + 1]] : [];
	});
	return [...args, ctx.isProjectTrusted() ? "--approve" : "--no-approve"];
}

export default function (pi: ExtensionAPI) {
	let running: AbortController | undefined;
	let waiting: string | undefined;

	async function git(cwd: string, signal: AbortSignal, ...args: string[]): Promise<string> {
		const result = await pi.exec("git", args, { cwd, signal, timeout: 5_000 });
		return result.code === 0 ? result.stdout.trim() : "";
	}

	async function repositoryFacts(cwd: string, signal: AbortSignal): Promise<string> {
		const root = await git(cwd, signal, "rev-parse", "--show-toplevel");
		if (!root) return `Working folder: ${cwd} (not a git repository)`;
		const [branch, status, log] = await Promise.all([
			git(cwd, signal, "branch", "--show-current"),
			git(cwd, signal, "status", "--short"),
			git(cwd, signal, "log", "-5", "--oneline"),
		]);
		const instructions = [...new Set([root, cwd])]
			.flatMap((folder) => INSTRUCTION_FILES.map((name) => join(folder, name)))
			.filter((path) => existsSync(path));
		return [
			`Working folder: ${cwd}`,
			`Repository root: ${root}`,
			`Branch: ${branch || "detached HEAD"}`,
			`Uncommitted changes:\n${status.slice(0, MAX_STATUS_CHARS) || "none"}`,
			`Last commits:\n${log || "none"}`,
			`Agent instruction files the receiver loads: ${instructions.join(", ") || "none"}`,
		].join("\n");
	}

	async function requestText(ctx: ExtensionContext, draft: string, folder: string, signal: AbortSignal): Promise<string> {
		const messages = ctx.sessionManager.buildSessionProjection().messages;
		const conversation = messages.length > 0 ? serializeConversation(convertToLlm(messages)) : "";
		const model = ctx.model;
		const target = model?.id ?? "GLM 5.3";
		const seesImages = model?.input.includes("image") ?? false;
		const parts = [
			`Receiver: ${target}. It ${seesImages ? "can" : "cannot"} view images. ${conversation ? "It holds the conversation below." : "It starts a new session and sees only your prompt."}`,
			`<repository_facts>\n${await repositoryFacts(ctx.cwd, signal)}\n</repository_facts>`,
		];
		if (conversation.length > MAX_CONVERSATION_CHARS) {
			const path = join(folder, "conversation.txt");
			await writeFile(path, conversation, { mode: 0o600 });
			parts.push(`Only the end of the conversation is below. The file ${path} holds all of it.`);
		}
		if (conversation) parts.push(`<conversation>\n${conversation.slice(-MAX_CONVERSATION_CHARS)}\n</conversation>`);
		parts.push(`<draft>\n${draft}\n</draft>`, "Rewrite the draft as your instructions say. Do not carry it out.");
		return parts.join("\n\n");
	}

	async function rewrite(ctx: ExtensionContext, draft: string, signal: AbortSignal) {
		const writer = WRITER_OVERRIDE || (ctx.model && `${ctx.model.provider}/${ctx.model.id}`);
		if (!writer) throw new Error("no model is selected. Choose one with /model.");
		const { command, args } = piCommand();
		const folder = await mkdtemp(join(tmpdir(), "pi-enhance-"));
		const sessionId = randomUUID();
		try {
			let text = await requestText(ctx, draft, folder, signal);
			for (let asked = 0; ; asked += 1) {
				const request = join(folder, `request-${asked}.md`);
				await writeFile(request, text, { mode: 0o600 });
				const result = await pi.exec(
					command,
					[
						...args, "-p",
						"--model", writer, "--thinking", WRITER_THINKING,
						"--tools", READ_ONLY_TOOLS,
						...extensionArgs(ctx, writer), "--no-skills", "--no-context-files",
						"--system-prompt", RULES,
						"--session-dir", folder, "--session-id", sessionId,
						`@${request}`,
					],
					{ cwd: ctx.cwd, signal, timeout: TURN_TIMEOUT_MS },
				);
				signal.throwIfAborted();
				if (result.killed) throw new Error(`no answer from ${writer} in ${TURN_TIMEOUT_MS / 60_000} minutes`);
				if (result.code !== 0) {
					// The last line holds the error. Startup warnings come before it.
					const why = (result.stderr || result.stdout).trim().split("\n").at(-1);
					throw new Error(why?.slice(0, 300) || `pi exited with code ${result.code}`);
				}

				const reply = parseReply(result.stdout);
				if (reply.kind === "prompt") return reply;
				if (reply.kind === "unusable") throw new Error(`${writer} returned no prompt: ${result.stdout.trim().slice(0, 200)}`);
				if (asked >= MAX_QUESTIONS) throw new Error(`the draft is still unclear: ${reply.question}`);

				const answer =
					reply.options.length > 1
						? await ctx.ui.select(reply.question, reply.options, { signal })
						: await ctx.ui.input(reply.question, undefined, { signal });
				signal.throwIfAborted();
				if (!answer) return undefined;
				text = `Answer: ${answer}\n\nNow finish the rewrite in the reply format.`;
			}
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	}

	async function run(ctx: ExtensionContext, draft: string, command: "enhance" | "enhanced") {
		const controller = new AbortController();
		running = controller;
		waiting = undefined;
		const started = Date.now();
		const showProgress = () =>
			ctx.ui.setWidget(WIDGET, [`✎ Enhancing… ${Math.round((Date.now() - started) / 1000)}s · /enhance cancels`]);
		showProgress();
		const timer = setInterval(showProgress, 1_000);

		try {
			const result = await rewrite(ctx, draft, controller.signal);
			// After an abort the session may be gone, so ctx must not be touched.
			if (controller.signal.aborted) return;
			clearInterval(timer);
			if (!result) {
				ctx.ui.setWidget(WIDGET, undefined);
				restoreDraft(ctx, draft, command);
				return;
			}
			const summary = [`✓ ${result.goal || "Prompt enhanced"}`, ...result.notes.split("\n").filter((line) => line.trim())];
			if (ctx.model && !isGlm(ctx.model.id)) summary.push(`Note: these rewriting rules are written for GLM. Your model is ${ctx.model.id}.`);
			if (command === "enhanced") {
				ctx.ui.setWidget(WIDGET, undefined);
				ctx.ui.notify(summary.join("\n"), "info");
				pi.sendUserMessage(result.prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
			} else if (ctx.ui.getEditorText().trim() === "") {
				ctx.ui.setEditorText(result.prompt);
				ctx.ui.setWidget(WIDGET, summary);
			} else {
				// The user typed during the run. Keep their text.
				waiting = result.prompt;
				ctx.ui.setWidget(WIDGET, [...summary, "The editor is not empty. Run /enhance to load the prompt."]);
			}
		} catch (error) {
			if (controller.signal.aborted) return;
			ctx.ui.setWidget(WIDGET, undefined);
			ctx.ui.notify(`Enhance failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			restoreDraft(ctx, draft, command);
		} finally {
			clearInterval(timer);
			if (running === controller) running = undefined;
		}
	}

	function restoreDraft(ctx: ExtensionContext, draft: string, command: string) {
		if (ctx.ui.getEditorText().trim() === "") ctx.ui.setEditorText(`/${command} ${draft}`);
	}

	function register(command: "enhance" | "enhanced", description: string) {
		pi.registerCommand(command, {
			description,
			handler: async (args, ctx) => {
				if (!ctx.hasUI) return;
				const draft = args.trim();
				if (running) {
					if (draft) {
						ctx.ui.notify("An enhance run is active. Run /enhance with no text to cancel it.", "warning");
						restoreDraft(ctx, draft, command);
						return;
					}
					running.abort();
					running = undefined;
					ctx.ui.setWidget(WIDGET, undefined);
					ctx.ui.notify("Enhance cancelled", "info");
				} else if (draft) {
					// Not awaited, so the editor stays usable during the run.
					void run(ctx, draft, command);
				} else if (waiting) {
					ctx.ui.setEditorText(waiting);
					waiting = undefined;
					ctx.ui.setWidget(WIDGET, undefined);
				} else {
					ctx.ui.notify(`Usage: /${command} <draft>`, "info");
				}
			},
		});
	}

	register("enhance", "Rewrite a draft into a clear prompt and put it in the editor");
	register("enhanced", "Rewrite a draft into a clear prompt and send it");

	// The summary belongs to the prompt in the editor, so it goes when a message is sent.
	pi.on("input", (_event, ctx) => {
		if (ctx.hasUI && !running && !waiting) ctx.ui.setWidget(WIDGET, undefined);
		return { action: "continue" };
	});

	pi.on("session_shutdown", () => {
		running?.abort();
		running = undefined;
	});
}
