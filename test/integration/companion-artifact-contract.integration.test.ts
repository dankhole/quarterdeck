import { execFile as execFileCallback } from "node:child_process";
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { type IncomingHttpHeaders, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { CompanionGateway } from "../../src/companion/gateway.js";
import { mobileCss, mobileHtml, mobileJs } from "../../src/companion/mobile.js";

const execFile = promisify(execFileCallback);
const root = process.cwd();
const hostedDirectory = join(root, "hosted-companion", "dist");
const relayOrigin = "https://relay.contract.example";
const serveOrigin = "https://phone.example.test";
const serveHost = new URL(serveOrigin).host;

class DomNode {
	textContent = "";
	className = "";
	hidden = false;
	disabled = false;
	type = "";
	children: DomNode[] = [];
	dataset: Record<string, string> = {};
	onclick: (() => unknown) | null = null;
	constructor(readonly tag = "") {}
	append(...nodes: DomNode[]) {
		this.children.push(...nodes.flatMap((node) => (node.tag === "fragment" ? node.children : [node])));
	}
	replaceChildren(...nodes: DomNode[]) {
		this.children = [];
		this.append(...nodes);
	}
	querySelectorAll(tag: string): DomNode[] {
		return this.children.flatMap((node) => (node.tag === tag ? [node] : node.querySelectorAll(tag)));
	}
	setAttribute(name: string, value: string) {
		if (name.startsWith("data-")) this.dataset[name.slice(5)] = value;
	}
	focus = vi.fn();
}

type GatewayResponse = { status: number; headers: IncomingHttpHeaders; body: string };
type ServeTask = {
	id: string;
	title: string;
	columnId: "in_progress" | "review";
	indicator: "running" | "review_ready" | null;
	state: string;
	preview: string | null;
	sessionInstanceId: string | null;
	canStart: boolean;
	canStop: boolean;
};

function requestGateway(
	gateway: CompanionGateway,
	path: string,
	body?: string,
	headers: Record<string, string> = {},
): Promise<GatewayResponse> {
	return new Promise((resolve, reject) => {
		const req = request(
			{
				hostname: "127.0.0.1",
				port: gateway.status().port ?? 0,
				path,
				method: body === undefined ? "GET" : "POST",
				agent: false,
				headers: { host: serveHost, ...headers },
			},
			(res) => {
				let responseBody = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					responseBody += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: responseBody }));
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}

function buttonNamed(node: DomNode, label: string) {
	return node.querySelectorAll("button").find((button) => button.textContent === label);
}

async function withFreshHostedBundle<T>(work: (directory: string) => Promise<T>): Promise<T> {
	const backup = await mkdtemp(join(tmpdir(), "quarterdeck-hosted-companion-backup-"));
	let existed = false;
	try {
		try {
			await stat(hostedDirectory);
			existed = true;
			await cp(hostedDirectory, join(backup, "dist"), { recursive: true });
		} catch (error: unknown) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
		}
		await execFile(process.execPath, [join(root, "scripts", "build-hosted-companion.mjs")], {
			cwd: root,
			env: { ...process.env, QUARTERDECK_RELAY_ORIGIN: relayOrigin },
		});
		return await work(hostedDirectory);
	} finally {
		await rm(hostedDirectory, { recursive: true, force: true });
		if (existed) await cp(join(backup, "dist"), hostedDirectory, { recursive: true });
		await rm(backup, { recursive: true, force: true });
	}
}

describe("companion artifact contracts", () => {
	it("builds a hosted relay artifact with an exact pinned connection origin and response-header contract", async () => {
		await withFreshHostedBundle(async (directory) => {
			const [html, css, bundle, headers] = await Promise.all(
				["index.html", "mobile.css", "mobile.js", "_headers"].map((name) =>
					readFile(join(directory, name), "utf8"),
				),
			);

			expect(html).toContain('<link rel="stylesheet" href="/mobile.css">');
			expect(html).toContain('<script defer src="/mobile.js"></script>');
			expect(css.length).toBeGreaterThan(1_000);
			expect(bundle).toContain(JSON.stringify(relayOrigin));
			expect(bundle).not.toContain("RELAY_ORIGIN");
			expect(headers).toBe(`/*
  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src wss://relay.contract.example; base-uri 'none'; frame-ancestors 'none'; form-action 'none'
  Referrer-Policy: no-referrer
  Cache-Control: no-store
  X-Content-Type-Options: nosniff
  Strict-Transport-Security: max-age=31536000
`);
		});
	});

	it("serves the private page through pairing, task Start and Stop, then removes access on revoke", async () => {
		const assetDirectory = await mkdtemp(join(tmpdir(), "quarterdeck-companion-serve-page-"));
		let task: ServeTask = {
			id: "task-1",
			title: "Fixture task",
			columnId: "review",
			indicator: null,
			state: "idle",
			preview: "A harmless fixture task.",
			sessionInstanceId: null,
			canStart: true,
			canStop: false,
		};
		const actions: Array<{ projectId: string; kind: string; sessionInstanceId: string | null }> = [];
		const gateway = new CompanionGateway(
			{
				snapshot: async () => ({ projectName: "Fixture project", tasks: [task] }),
				action: async (projectId, command) => {
					actions.push({ projectId, kind: command.kind, sessionInstanceId: command.sessionInstanceId });
					task =
						command.kind === "start"
							? {
									...task,
									columnId: "in_progress",
									indicator: "running",
									state: "running",
									sessionInstanceId: "session-1",
									canStart: false,
									canStop: true,
								}
							: {
									...task,
									columnId: "review",
									indicator: "review_ready",
									state: "idle",
									sessionInstanceId: null,
									canStart: true,
									canStop: false,
								};
					return { ok: true };
				},
			},
			assetDirectory,
		);
		try {
			await Promise.all([
				writeFile(join(assetDirectory, "index.html"), mobileHtml),
				writeFile(join(assetDirectory, "mobile.css"), mobileCss),
				writeFile(join(assetDirectory, "mobile.js"), mobileJs),
			]);
			await gateway.enable({
				origin: serveOrigin,
				port: 0,
				projectId: "fixture",
				generation: gateway.status().generation,
			});

			const [page, script] = await Promise.all([
				requestGateway(gateway, "/"),
				requestGateway(gateway, "/mobile.js"),
			]);
			expect(page).toMatchObject({ status: 200, body: mobileHtml });
			expect(page.headers["content-security-policy"]).toBe(
				"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
			);
			expect(script).toMatchObject({ status: 200, body: mobileJs });
			expect(script.headers["content-type"]).toBe("text/javascript; charset=utf-8");

			const invite = gateway.pair(gateway.status());
			const nodes = Object.fromEntries(
				Array.from(mobileHtml.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, new DomNode()]),
			) as Record<string, DomNode>;
			const location = { hash: new URL(invite.url).hash, pathname: "/", search: "" };
			let cookie = "";
			const fetch = async (path: string, init?: { body?: string; headers?: Record<string, string> }) => {
				const response = await requestGateway(gateway, path, init?.body, {
					...(init?.body === undefined ? {} : { origin: serveOrigin }),
					...(init?.headers ?? {}),
					...(cookie ? { cookie } : {}),
				});
				const setCookie = response.headers["set-cookie"]?.[0];
				if (setCookie) cookie = setCookie.split(";")[0] ?? "";
				return {
					status: response.status,
					ok: response.status >= 200 && response.status < 300,
					type: "basic",
					headers: { get: (name: string) => response.headers[name.toLowerCase()] ?? null },
					json: async () => JSON.parse(response.body),
				};
			};
			const listeners = new Map<string, () => void>();
			runInNewContext(script.body, {
				location,
				history: { replaceState: vi.fn(() => (location.hash = "")) },
				document: {
					hidden: false,
					activeElement: null,
					getElementById: (id: string) => nodes[id],
					createElement: (tag: string) => new DomNode(tag),
					createTextNode: () => new DomNode("text"),
					createDocumentFragment: () => new DomNode("fragment"),
					addEventListener: (name: string, callback: () => void) => listeners.set(name, callback),
				},
				window: {
					addEventListener: (name: string, callback: () => void) => listeners.set(name, callback),
					confirm: vi.fn(() => true),
				},
				fetch,
				setTimeout: () => 1,
				clearTimeout: vi.fn(),
				AbortController,
				AbortSignal,
				URLSearchParams,
				crypto,
			});

			await vi.waitFor(() => expect(nodes.project.textContent).toBe("Fixture project"));
			expect(location.hash).toBe("");
			expect(cookie).toMatch(/^__Host-quarterdeck-phone=/);
			const start = buttonNamed(nodes["review-tasks"], "Start");
			await start?.onclick?.();
			await vi.waitFor(() => expect(buttonNamed(nodes["in_progress-tasks"], "Stop")).toBeDefined());

			const stop = buttonNamed(nodes["in_progress-tasks"], "Stop");
			await stop?.onclick?.();
			await vi.waitFor(() => expect(buttonNamed(nodes["review-tasks"], "Start")).toBeDefined());
			expect(actions).toEqual([
				{ projectId: "fixture", kind: "start", sessionInstanceId: null },
				{ projectId: "fixture", kind: "stop", sessionInstanceId: "session-1" },
			]);

			gateway.revoke(gateway.status());
			await nodes.refresh.onclick?.();
			expect(nodes.board.hidden).toBe(true);
			expect(nodes["connection-status"].textContent).toContain("Not paired, or access has ended.");
		} finally {
			await gateway.shutdown();
			await rm(assetDirectory, { recursive: true, force: true });
		}
	});
});
