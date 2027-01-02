/**
 * /enhance <draft>   rewrites the draft and puts the prompt in the editor.
 * /enhanced <draft>  does the same, then sends the prompt.
 * /enhance           with no draft: cancels a run, or loads a prompt that is waiting.
 *
 * In a conversation, the rewrite repeats the session's last request and adds the
 * rules and the draft at its end, so the provider's prompt cache covers the
 * conversation. Without a usable cache, a separate read-only `pi -p` process does
 * it. Neither adds anything to this session. The rules are in glm-rules.md.
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

// "provider/model". Without it, the session's current model writes the prompt.
const WRITER_OVERRIDE = process.env.PI_ENHANCE_MODEL;
// GLM 5.3 accepts low, high and max. Pi picks the nearest level a model supports.
// Without it, a replay keeps the session's level, because another level misses the
// cache on GLM. A separate process uses low.
const THINKING_OVERRIDE = process.env.PI_ENHANCE_THINKING;
const WRITER_THINKING = THINKING_OVERRIDE ?? "low";
const READ_ONLY_TOOLS = "read,grep,find,ls";
const TURN_TIMEOUT_MS = 5 * 60_000;
const MAX_QUESTIONS = 2;
const MAX_CONVERSATION_CHARS = 120_000;
// Up to this size, a replay without a cache costs no more than a separate process,
// which gets up to MAX_CONVERSATION_CHARS of the conversation.
const SMALL_PROMPT_TOKENS = 30_000;
// For models that do not declare how long their prompt cache lives.
const DEFAULT_CACHE_MS = 5 * 60_000;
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

type Model = NonNullable<ExtensionContext["model"]>;
type Messages = Parameters<typeof convertToLlm>[0];
/** The session's last model request: what was sent, and the messages that came after it. */
type LastRequest = { model: Model; thinking: ReturnType<ExtensionAPI["getThinkingLevel"]>; sent: Messages; after: Messages; at: number; tokens: number };

const REPLAY_INTRO = [
	"This message is a side request from the /enhance command, apart from the work above. Do not continue that work. Follow the rules below for this one reply.",
	"You have no tools for this reply, so skip each lookup the rules mention. Write with what the conversation and this message show, and mark as unverified what only a lookup could confirm.",
].join("\n\n");
// At a high thinking level, GLM 5.3 otherwise thinks for thousands of tokens.
const REPLAY_HASTE = "This is a quick edit of a short text. Do not think it over: start your reply with <goal> or <question> straight away.";

/** The messages without a trailing tool call that has no result yet. Providers reject those. */
function settled(messages: Messages): Messages {
	const answered = new Set(messages.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : [])));
	const open = messages.findIndex(
		(message) => message.role === "assistant" && message.content.some((part) => part.type === "toolCall" && !answered.has(part.id)),
	);
	return open < 0 ? messages : messages.slice(0, open);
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
	let last: LastRequest | undefined;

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

	async function requestText(ctx: ExtensionContext, draft: string, signal: AbortSignal, holds: string, conversation: string[] = []): Promise<string> {
		const model = ctx.model;
		const seesImages = model?.input.includes("image") ?? false;
		return [
			`Receiver: ${model?.id ?? "GLM 5.3"}. It ${seesImages ? "can" : "cannot"} view images. ${holds}`,
			`<repository_facts>\n${await repositoryFacts(ctx.cwd, signal)}\n</repository_facts>`,
			...conversation,
			`<draft>\n${draft}\n</draft>`,
			"Rewrite the draft as your instructions say. Do not carry it out.",
		].join("\n\n");
	}

	/** The request for a separate process, which gets the conversation as text. */
	async function fullRequest(ctx: ExtensionContext, draft: string, folder: string, signal: AbortSignal): Promise<string> {
		const messages = ctx.sessionManager.buildSessionProjection().messages;
		const conversation = messages.length > 0 ? serializeConversation(convertToLlm(messages)) : "";
		if (!conversation) return requestText(ctx, draft, signal, "It starts a new session and sees only your prompt.");
		const parts = [`<conversation>\n${conversation.slice(-MAX_CONVERSATION_CHARS)}\n</conversation>`];
		if (conversation.length > MAX_CONVERSATION_CHARS) {
			const path = join(folder, "conversation.txt");
			await writeFile(path, conversation, { mode: 0o600 });
			parts.unshift(`Only the end of the conversation is below. The file ${path} holds all of it.`);
		}
		return requestText(ctx, draft, signal, "It holds the conversation below.", parts);
	}

	/** The last request, when repeating it costs less than a separate process. */
	function replayable(ctx: ExtensionContext, writer: string): LastRequest | undefined {
		if (!last || THINKING_OVERRIDE || `${last.model.provider}/${last.model.id}` !== writer) return undefined;
		// Pi removes images from its own requests with this setting. A replay would send them.
		if (pi.getSettings().images?.blockImages) return undefined;
		const seconds = last.model.promptCache?.short;
		const cacheMs = seconds === undefined ? DEFAULT_CACHE_MS : seconds * 1_000;
		return last.tokens <= SMALL_PROMPT_TOKENS || Date.now() - last.at < cacheMs ? last : undefined;
	}

	type Ask = (text: string) => Promise<string>;

	/** Repeats the last request with one more message, so the start of it is in the prompt cache. */
	function replayWriter(ctx: ExtensionContext, request: LastRequest, signal: AbortSignal): Ask {
		const messages = convertToLlm([...request.sent, ...settled(request.after)]);
		return async (text) => {
			messages.push({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
			const reply = await ctx.modelRegistry
				.streamSimple(request.model, { messages }, {
					reasoning: request.thinking === "off" ? undefined : request.thinking,
					sessionId: ctx.sessionManager.getSessionId(),
					disableContinuation: true,
					signal: AbortSignal.any([signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]),
				})
				.result();
			signal.throwIfAborted();
			if (reply.stopReason !== "stop") throw new Error(reply.errorMessage ?? `the model stopped with "${reply.stopReason}"`);
			messages.push(reply);
			return reply.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
		};
	}

	/** Runs a separate read-only Pi for each turn of the rewrite. */
	function processWriter(ctx: ExtensionContext, writer: string, folder: string, signal: AbortSignal): Ask {
		const { command, args } = piCommand();
		const sessionId = randomUUID();
		let turn = 0;
		return async (text) => {
			const request = join(folder, `request-${turn++}.md`);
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
			return result.stdout;
		};
	}

	/** Gets the prompt from a first reply, and asks the user the writer's questions. */
	async function converse(ctx: ExtensionContext, writer: string, ask: Ask, first: string, signal: AbortSignal) {
		let text = first;
		for (let asked = 0; ; asked += 1) {
			const reply = parseReply(text);
			if (reply.kind === "prompt") return reply;
			if (reply.kind === "unusable") throw new Error(`${writer} returned no prompt: ${text.trim().slice(0, 200)}`);
			if (asked >= MAX_QUESTIONS) throw new Error(`the draft is still unclear: ${reply.question}`);

			const answer =
				reply.options.length > 1
					? await ctx.ui.select(reply.question, reply.options, { signal })
					: await ctx.ui.input(reply.question, undefined, { signal });
			signal.throwIfAborted();
			if (!answer) return undefined;
			text = await ask(`Answer: ${answer}\n\nNow finish the rewrite in the reply format.`);
		}
	}

	async function rewrite(ctx: ExtensionContext, draft: string, signal: AbortSignal) {
		const writer = WRITER_OVERRIDE || (ctx.model && `${ctx.model.provider}/${ctx.model.id}`);
		if (!writer) throw new Error("no model is selected. Choose one with /model.");

		const request = replayable(ctx, writer);
		if (request) {
			const ask = replayWriter(ctx, request, signal);
			const rules = `<rules>\n${(await readFile(RULES, "utf8")).trim()}\n</rules>`;
			const text = [REPLAY_INTRO, rules, await requestText(ctx, draft, signal, "It holds the conversation above."), REPLAY_HASTE].join("\n\n");
			// A failed request, or a tool call in place of a prompt, goes to a separate process.
			const first = await ask(text).catch(() => "");
			signal.throwIfAborted();
			if (parseReply(first).kind !== "unusable") return converse(ctx, writer, ask, first, signal);
		}

		const folder = await mkdtemp(join(tmpdir(), "pi-enhance-"));
		try {
			const ask = processWriter(ctx, writer, folder, signal);
			return await converse(ctx, writer, ask, await ask(await fullRequest(ctx, draft, folder, signal)), signal);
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

	// Runs after every `context` handler, so `messages` is what the provider gets.
	pi.on("context_with_system", (event, ctx) => {
		last = ctx.model && { model: ctx.model, thinking: pi.getThinkingLevel(), sent: event.messages.slice(), after: [], at: Date.now(), tokens: Infinity };
	});
	pi.on("message_end", ({ message }) => {
		if (!last) return;
		last.after.push(message);
		if (message.role === "assistant") last.tokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite || Infinity;
	});
	// The next request will not start like the last one.
	const forget = () => void (last = undefined);
	pi.on("session_start", forget);
	pi.on("session_compact", forget);
	pi.on("session_tree", forget);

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
