// Renders the README images. Needs Google Chrome, img2webp, cwebp and the two Geist fonts.
//   node docs/visuals/render.mjs <folder with Geist-Variable.ttf and GeistMono-Variable.ttf> [frames folder]
// To watch the banner in a browser, copy the fonts next to it and open banner.html#play
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = import.meta.dirname, [fonts, keep] = process.argv.slice(2);
if (!fonts) throw new Error("Give the folder that holds the Geist fonts.");
const FPS = 25;
const work = mkdtempSync(join(tmpdir(), "banner-"));
for (const name of readdirSync(here)) if (/\.(html|css)$/.test(name)) copyFileSync(join(here, name), join(work, name));
for (const name of ["Geist-Variable.ttf", "GeistMono-Variable.ttf"]) copyFileSync(join(fonts, name), join(work, name));

const chrome = spawn(process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	["--headless=new", "--remote-debugging-port=0", "--hide-scrollbars", "--allow-file-access-from-files", `--user-data-dir=${join(work, "profile")}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const port = await new Promise((done) => { let all = ""; chrome.stderr.on("data", (d) => { all += d; const m = all.match(/127\.0\.0\.1:(\d+)/); if (m) done(m[1]); }); });

async function open(page, width, height) {
	const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
	const socket = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map();
	await new Promise((done) => (socket.onopen = done));
	let id = 0;
	socket.onmessage = ({ data }) => { const m = JSON.parse(data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
	const send = (method, params = {}) => new Promise((done, fail) => { waiting.set(++id, (m) => (m.error || m.result.exceptionDetails ? fail(new Error(JSON.stringify(m.error ?? m.result.exceptionDetails))) : done(m.result))); socket.send(JSON.stringify({ id, method, params })); });
	await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
	await send("Page.navigate", { url: `file://${join(work, page)}` });
	const run = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
	while (!(await run(`location.protocol === "file:" && document.readyState === "complete"`))) await new Promise((r) => setTimeout(r, 50));
	return { run, send };
}

async function banner(theme, shape) {
	const name = `banner${shape ? "-phone" : ""}-${theme}`, tab = await open(`banner.html#${theme}${shape}`, 800, 600);
	const { seconds } = await tab.run("ready"), folder = join(keep ?? work, name);
	mkdirSync(folder, { recursive: true });
	const files = [];
	for (let i = 0; i < seconds * FPS; i++) {
		files.push(join(folder, `${String(i).padStart(3, "0")}.png`));
		writeFileSync(files[i], Buffer.from(await tab.run(`frame(${i / FPS}, ${shape ? .8 : .75})`), "base64"));
	}
	execFileSync("img2webp", ["-loop", "0", "-min_size", ...files.flatMap((f) => ["-d", String(1000 / FPS), "-lossy", "-q", "90", "-m", "4", f]), "-o", join(here, `${name}.webp`)], { stdio: "ignore" });
	// For people who ask their system for less motion.
	execFileSync("cwebp", ["-quiet", "-lossless", files[0], "-o", join(here, `${name}-still.webp`)]);
}
async function figure(theme, shape) {
	const name = `figure${shape ? "-phone" : ""}-${theme}`, tab = await open(`figure.html#${theme}`, shape ? 1080 : 2400, 800);
	await tab.run("document.fonts.ready.then(() => 1)");
	const height = await tab.run("Math.ceil(document.body.getBoundingClientRect().height)");
	const { data } = await tab.send("Page.captureScreenshot", { captureBeyondViewport: true, clip: { x: 0, y: 0, width: shape ? 1080 : 2400, height, scale: 1 } });
	writeFileSync(join(work, `${name}.png`), Buffer.from(data, "base64"));
	execFileSync("cwebp", ["-quiet", "-lossless", join(work, `${name}.png`), "-o", join(here, `${name}.webp`)]);
}
try {
	await Promise.all(["dark", "light"].flatMap((theme) => ["", "-phone"].flatMap((shape) => [banner(theme, shape), figure(theme, shape)])));
} finally {
	chrome.kill();
	await new Promise((done) => chrome.once("exit", done));
	rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
