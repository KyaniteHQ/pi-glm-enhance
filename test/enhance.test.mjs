import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { editorText, notice, REPLY, startPi, widget } from "./harness.mjs";

const lastUserText = (body) => {
	const { content } = body.messages.findLast((m) => m.role === "user");
	return typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
};

/** Starts Pi, runs the steps and always stops Pi. */
const withPi = (options, steps) => async () => {
	const pi = await startPi(options);
	try {
		await steps(pi);
	} finally {
		await pi.stop();
	}
};

// Each test has its own Pi and server, so they can overlap.
describe("pi-glm-enhance", { concurrency: 5 }, () => {
test("/enhance uses the current model and puts the prompt in the editor", withPi({}, async (pi) => {
	pi.prompt("/enhance rename a to b");
	const { text } = await pi.until(editorText, "prompt in the editor");
	assert.equal(text, "Rename the flag `a` to `b`.");
	assert.equal(pi.requests.length, 1);
	const [request] = pi.requests;
	assert.equal(request.model, "glm-5.3");
	assert.match(lastUserText(request), /<draft>\nrename a to b\n<\/draft>/);
	assert.match(JSON.stringify(request.messages[0]), /You rewrite rough drafts into prompts/);
	assert.deepEqual(request.tools.map((tool) => tool.function.name).sort(), ["find", "grep", "ls", "read"]);
	// The standalone binary's virtual script path must not reach the model as text.
	assert.doesNotMatch(JSON.stringify(request.messages), /\$bunfs/);
	assert.ok(!pi.events.some(widget(/written for GLM/)), "no notice on a GLM model");
}));

test("/enhanced sends the prompt", withPi({}, async (pi) => {
	pi.prompt("/enhanced rename a to b");
	await pi.until((e) => e.type === "message_end" && e.message.role === "user", "sent message");
	await pi.until((e) => e.type === "agent_end", "answer");
	assert.equal(lastUserText(pi.requests.at(-1)), "Rename the flag `a` to `b`.");
}));

for (const [provider, name] of [["extension", "an installed extension"], ["flag", "an extension passed with -e"]]) {
	test(`the writer can use a provider from ${name}`, withPi({ provider }, async (pi) => {
		pi.prompt("/enhance rename a to b");
		const result = await pi.until((e) => editorText(e) || notice(/failed/)(e), "result");
		assert.equal(result.text, "Rename the flag `a` to `b`.", result.message);
		assert.deepEqual(pi.requests[0].tools.map((tool) => tool.function.name).sort(), ["find", "grep", "ls", "read"]);
	}));
}

test("a model that is not GLM still works and shows the notice", withPi({ models: ["other-1"] }, async (pi) => {
	pi.prompt("/enhance rename a to b");
	await pi.until(editorText, "prompt in the editor");
	await pi.until(widget(/rules are written for GLM\. Your model is other-1/), "notice");
	assert.match(lastUserText(pi.requests[0]), /Receiver: other-1\./);
}));

test("PI_ENHANCE_MODEL overrides the current model", withPi({ models: ["glm-5.3", "writer"], env: { PI_ENHANCE_MODEL: "fake/writer" } }, async (pi) => {
	pi.prompt("/enhance rename a to b");
	await pi.until(editorText, "prompt in the editor");
	assert.equal(pi.requests[0].model, "writer");
}));

test("a question from the writer is asked, and the answer goes back", withPi({
	reply: (_body, n) => (n === 1 ? "<question>\nWhich flag?\n- a\n- c\n</question>" : REPLY),
}, async (pi) => {
	pi.prompt("/enhance rename the flag");
	const question = await pi.until((e) => e.method === "select", "question");
	assert.deepEqual(question.options, ["a", "c"]);
	pi.send({ type: "extension_ui_response", id: question.id, value: "c" });
	await pi.until(editorText, "prompt in the editor");
	assert.match(lastUserText(pi.requests[1]), /Answer: c/);
}));

test("an unusable reply gives the draft back", withPi({ reply: () => "no tags here" }, async (pi) => {
	pi.prompt("/enhance rename a to b");
	await pi.until(notice(/Enhance failed: .*returned no prompt/), "error");
	const { text } = await pi.until(editorText, "draft in the editor");
	assert.equal(text, "/enhance rename a to b");
}));

test("/enhance with no text cancels a run", withPi({ reply: () => new Promise(() => {}) }, async (pi) => {
	pi.prompt("/enhance rename a to b");
	await pi.until(widget(/Enhancing/), "progress");
	pi.prompt("/enhance");
	await pi.until(notice(/Enhance cancelled/), "cancel notice");
	assert.ok(!pi.events.some(editorText));
}));

test("only the last 120,000 characters of a long chat are in the request", withPi({
	reply: (body) => (JSON.stringify(body.messages[0]).includes("You rewrite rough drafts") ? REPLY : "ok"),
}, async (pi) => {
	pi.prompt(`START-OF-CHAT ${"x".repeat(130_000)} END-OF-CHAT`);
	await pi.until((e) => e.type === "agent_settled", "first answer");
	pi.prompt("/enhance rename a to b");
	await pi.until(editorText, "prompt in the editor");
	const text = lastUserText(pi.requests.at(-1));
	const chat = text.match(/<conversation>\n([\s\S]*)\n<\/conversation>/)[1];
	assert.equal(chat.length, 120_000);
	assert.match(chat, /END-OF-CHAT/);
	assert.doesNotMatch(text, /START-OF-CHAT/);
}));
});
