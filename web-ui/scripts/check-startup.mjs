import { relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { JSDOM } from "jsdom";
import { build, normalizePath } from "vite";

// The pre-split build is a comparison point, not a byte-exact budget.
const baseline = { raw: 4_882_096, gzip: 1_328_715 };
const gitView = "git/git-view.tsx";
const deferred = [
	gitView,
	"git/panels/diff-viewer-panel.tsx",
	"git/panels/conflict-resolution-panel.tsx",
	"editor/review-document-diff.tsx",
	"git/files-view.tsx",
	"git/git-history-view.tsx",
	"compare-window/compare-window-root.tsx",
	"settings/runtime-settings-dialog.tsx",
	"settings/prompt-shortcut-editor-dialog.tsx",
	// Search inputs must accept keystrokes immediately; only the preview is deferred.
	"search/search-preview-editor.tsx",
	"work/work-view.tsx",
	"@codemirror/view",
];

// Load the regular Vite config, including production aliases and selective xterm minification.
const root = resolve(import.meta.dirname, "..");
process.env.NODE_ENV = "production";
// Use a production-length marker so shared chunks cannot accidentally satisfy the entry check.
process.env.QUARTERDECK_BUILD_ID = "00000000-0000-4000-8000-000000000001";
const { output } = await build({ root, mode: "production", logLevel: "error", build: { write: false } });
const chunks = output.filter((item) => item.type === "chunk");
const byFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
const startupRoots = chunks.filter((chunk) => chunk.isEntry);
if (!startupRoots.length) throw new Error("Missing renderer entry");

function getChunk(name, from) {
	const chunk = byFile.get(name);
	if (!chunk) throw new Error(`Missing chunk ${name} referenced by ${from}`);
	return chunk;
}

// Set iteration visits newly added imports and counts shared chunks only once.
function staticGraph(roots) {
	const graph = new Set(roots);
	for (const chunk of graph) {
		for (const name of chunk.imports) graph.add(getChunk(name, chunk.fileName));
	}
	return graph;
}

// HTML can request JS outside the entry's static graph. Parse without executing it.
const html = output.find((item) => item.type === "asset" && item.fileName === "index.html");
if (!html) throw new Error("Missing production index.html");
const document = JSDOM.fragment(Buffer.from(html.source).toString("utf8"));
const entry = document.querySelector('script[type="module"][src]');
if (!entry) throw new Error("Missing renderer script in index.html");
const startupScripts = 'script[type="module"][src], link[rel~="modulepreload"][href], link[rel~="preload"][as="script"][href]';
for (const tag of document.querySelectorAll(startupScripts)) {
	const url = new URL(tag.getAttribute("src") ?? tag.getAttribute("href"), "https://renderer.invalid/");
	const name = decodeURIComponent(url.pathname.slice(1));
	const chunk = getChunk(name, html.fileName);
	startupRoots.push(chunk);
	if (tag === entry && !chunk.code.includes(process.env.QUARTERDECK_BUILD_ID)) {
		throw new Error("Renderer entry must contain the paired desktop build ID");
	}
}

function report(label, bytes, before) {
	const comparison = before ? ` (${((bytes / before - 1) * 100).toFixed(1)}% vs ${before.toLocaleString("en-US")})` : "";
	console.log(`${label}: ${bytes.toLocaleString("en-US")} bytes${comparison}`);
}

function reportGraph(label, graph, before) {
	let raw = 0;
	let gzip = 0;
	for (const chunk of graph) {
		raw += Buffer.byteLength(chunk.code);
		gzip += gzipSync(chunk.code).length;
	}
	console.log(`${label}: ${graph.size} of ${chunks.length} chunks`);
	report("Raw", raw, before?.raw);
	report("Gzip (per file)", gzip, before?.gzip);
}

const startup = staticGraph(startupRoots);
reportGraph("Production startup JS", startup, baseline);

const components = resolve(root, "src/components");
const owners = new Map(deferred.map((path) => [path, new Set()]));
for (const chunk of chunks) {
	for (const id of chunk.moduleIds) {
		const path = normalizePath(id).includes("/node_modules/@codemirror/view/")
			? "@codemirror/view"
			: normalizePath(relative(components, id));
		owners.get(path)?.add(chunk);
	}
}
for (const [path, files] of owners) {
	if (!files.size) {
		console.error(`Missing from production output: ${path}`);
		process.exitCode = 1;
	} else if (!files.isDisjointFrom(startup)) {
		console.error(`Loaded or preloaded at startup: ${path}`);
		process.exitCode = 1;
	}
}

// A dynamic target may be a facade. Identify Git by its static imports, not by generated filenames.
const targets = new Set();
for (const chunk of startup) {
	for (const name of chunk.dynamicImports) targets.add(getChunk(name, chunk.fileName));
}
const gitGraphs = [...targets]
	.map((target) => staticGraph([target]))
	.filter((graph) => !owners.get(gitView).isDisjointFrom(graph));
if (gitGraphs.length !== 1) {
	throw new Error(`Expected exactly one startup dynamic target with ${gitView} in its static graph, found ${gitGraphs.length}`);
}
const [git] = gitGraphs;
reportGraph("Incremental Git shell JS", git.difference(startup));
for (const [path, files] of owners) {
	if (path !== gitView && !files.isDisjointFrom(git)) {
		console.error(`Statically loaded by Git shell: ${path}`);
		process.exitCode = 1;
	}
}
if (!process.exitCode) console.log(`Verified ${deferred.length} deferred modules.`);
