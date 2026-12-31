// Runs the real Pi in RPC mode with an empty config folder and a fake model
// server, so the tests use no real model, no account and none of your extensions.
// PI_BIN chooses the Pi to test. The default is `pi` on the PATH.
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const PACKAGE = dirname(dirname(fileURLToPath(import.meta.url)));
export const REPLY = "<goal>Rename the flag</goal>\n<notes></notes>\n<prompt>\nRename the flag `a` to `b`.\n</prompt>";

const model = (id) => ({ id, name: id, reasoning: true, input: ["text"], contextWindow: 200_000, maxTokens: 8_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
const providerConfig = (url, ids) => ({ baseUrl: url, apiKey: "test", api: "openai-completions", models: ids.map(model) });

/** Answers each request with reply(body). `requests` holds every request body. */
async function modelServer(reply) {
	const requests = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const parsed = JSON.parse(body);
		requests.push(parsed);
		const text = await reply(parsed, requests.length);
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (delta, finish_reason = null) =>
			res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: parsed.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
		send({ role: "assistant", content: text });
		send({}, "stop");
		res.end("data: [DONE]\n\n");
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	return { url: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => (server.closeAllConnections(), server.close()) };
}

/**
 * Starts Pi with this package installed.
 * `provider: "extension"` registers the provider from an extension in the config folder,
 * `"flag"` from an extension passed with -e, and `"config"` from models.json.
 */
export async function startPi({ models = ["glm-5.3"], provider = "config", reply = () => REPLY, env = {}, source = PACKAGE } = {}) {
	const home = mkdtempSync(join(tmpdir(), "pi-glm-enhance-test-"));
	const agent = join(home, "agent");
	const cwd = join(home, "project");
	const pack = join(home, "package");
	mkdirSync(join(agent, "extensions"), { recursive: true });
	mkdirSync(cwd);
	for (const file of ["package.json", "index.ts", "glm-rules.md"]) cpSync(join(source, file), join(pack, file));

	const server = await modelServer(reply);
	const config = providerConfig(server.url, models);
	const args = ["--mode", "rpc", "--no-session", "--model", `fake/${models[0]}`];
	const code = `export default (pi) => pi.registerProvider("fake", ${JSON.stringify(config)});\n`;
	if (provider === "extension") writeFileSync(join(agent, "extensions", "provider.ts"), code);
	if (provider === "flag") {
		writeFileSync(join(home, "provider.ts"), code);
		args.push("-e", join(home, "provider.ts"));
	}
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: provider === "config" ? { fake: config } : {} }));
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [pack], enableInstallTelemetry: false }));

	const { PI_ENHANCE_MODEL, PI_ENHANCE_THINKING, ...base } = process.env;
	const child = spawn(process.env.PI_BIN ?? "pi", args, {
		cwd,
		env: { ...base, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", ...env },
	});
	const events = [];
	const waiters = new Set();
	let stderr = "";
	let exited = false;
	// Listen from the start: Pi can exit before stop() is called.
	const closed = new Promise((done) => child.once("close", done)).then(() => {
		exited = true;
		for (const check of [...waiters]) check();
	});
	child.stderr.on("data", (data) => (stderr += data));
	createInterface({ input: child.stdout }).on("line", (line) => {
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		events.push(event);
		for (const check of [...waiters]) check();
	});
	const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

	return {
		requests: server.requests,
		events,
		send,
		prompt: (message) => send({ type: "prompt", message }),
		/** The first event that matches, including past ones. */
		until: (match, what, ms = 25_000) =>
			new Promise((done, fail) => {
				const check = () => {
					const found = events.find(match);
					if (!found && !exited) return;
					clearTimeout(timer);
					waiters.delete(check);
					if (found) done(found);
					else giveUp("Pi exited");
				};
				const giveUp = (why) => {
					waiters.delete(check);
					const seen = events.filter((e) => e.type === "extension_ui_request").map((e) => e.message ?? e.text ?? e.widgetLines);
					fail(new Error(`${why}: no ${what}. UI events: ${JSON.stringify(seen).slice(-1500)}\nstderr: ${stderr.slice(-800)}`));
				};
				const timer = setTimeout(giveUp, ms, "Timed out");
				waiters.add(check);
				check();
			}),
		stop: async () => {
			child.kill();
			await closed;
			server.close();
			rmSync(home, { recursive: true, force: true });
		},
	};
}

export const editorText = (e) => e.method === "set_editor_text";
export const notice = (pattern) => (e) => e.method === "notify" && pattern.test(e.message);
export const widget = (pattern) => (e) => e.method === "setWidget" && pattern.test((e.widgetLines ?? []).join("\n"));
