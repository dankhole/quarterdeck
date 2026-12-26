import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
	HOOK_HTTP_PROJECT_ID_HEADER,
	HOOK_HTTP_SESSION_INSTANCE_ID_HEADER,
	HOOK_HTTP_TASK_ID_HEADER,
	HOOK_HTTP_TOKEN_HEADER,
	QUARTERDECK_HOOK_HTTP_TOKEN_ENV,
} from "../../../src/terminal/hook-http-channel";
import {
	QUARTERDECK_HOOK_PROJECT_ID_ENV,
	QUARTERDECK_HOOK_SESSION_INSTANCE_ID_ENV,
	QUARTERDECK_HOOK_TASK_ID_ENV,
} from "../../../src/terminal/hook-runtime-context";
import {
	buildPiLifecycleExtensionSource,
	QUARTERDECK_PI_HOOK_COMMAND_ENV,
	QUARTERDECK_PI_HOOK_HTTP_URL_ENV,
	QUARTERDECK_PI_WORKTREE_TRUST_SCOPE_ENV,
} from "../../../src/terminal/pi-lifecycle-extension";
import { createPiLifecycleClockHarness, type LifecycleContext } from "../../utilities/pi-lifecycle-clock-harness";
import { useProcessTestBudget } from "../../utilities/process-test-budget";

// Real-clock optional-subagent cases cross the provider's wake-grace window.
// Process-boundary publication/packaging has its own narrow fixture tests.
useProcessTestBudget();

const HOOK_COMMAND_ENV_PLACEHOLDER = "__QUARTERDECK_PI_HOOK_COMMAND_ENV__";
const HOOK_HTTP_URL_ENV_PLACEHOLDER = "__QUARTERDECK_PI_HOOK_HTTP_URL_ENV__";
const WORKTREE_TRUST_SCOPE_ENV_PLACEHOLDER = "__QUARTERDECK_PI_WORKTREE_TRUST_SCOPE_ENV__";
const PI_LIFECYCLE_RUNTIME_ASSET_URL = new URL(
	"../../../src/terminal/pi-lifecycle-extension.runtime.js",
	import.meta.url,
);

function readPiLifecycleRuntimeAsset(): string {
	return readFileSync(fileURLToPath(PI_LIFECYCLE_RUNTIME_ASSET_URL), "utf8");
}

function expectNodeSyntaxCheck(filePath: string): void {
	const result = spawnSync(process.execPath, ["--check", filePath], {
		encoding: "utf8",
	});
	expect(result.status, result.stderr || result.stdout).toBe(0);
}

function listenerBlock(source: string, eventName: string): string {
	const start = source.indexOf(`pi.on("${eventName}"`);
	expect(start).toBeGreaterThanOrEqual(0);
	const next = source.indexOf("\n\tpi.on(", start + 1);
	return next === -1 ? source.slice(start) : source.slice(start, next);
}

type PiExtensionContextHarness = LifecycleContext;

type PiEventHandlerHarness = (
	event: Record<string, unknown>,
	context: PiExtensionContextHarness,
) => unknown | Promise<unknown>;

/**
 * Minimal stand-in for Pi's shared cross-extension bus (`pi.events`), which
 * the third-party `pi-subagents` extension uses to announce background
 * worker lifecycle (`subagent:async-started` / `subagent:async-complete`).
 * Real Pi's bus signature is `on(channel, handler) => unsubscribe` plus
 * `emit`; this harness only needs enough of that to drive the extension's
 * listeners from a test.
 */
interface PiLifecycleEventsBusHarness {
	on(channel: string, handler: (payload: unknown) => void): () => void;
	emit(channel: string, payload: unknown): void;
}

function flagValue(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	return index === -1 ? undefined : args[index + 1];
}

interface PiExtensionApiHarness {
	on(eventName: string, handler: PiEventHandlerHarness): void;
	events?: PiLifecycleEventsBusHarness;
}

async function loadPiLifecycleExtension(): Promise<(pi: PiExtensionApiHarness) => void> {
	const tempDir = await mkdtemp(join(tmpdir(), "quarterdeck-pi-extension-runtime-"));
	const emittedPath = join(tempDir, "quarterdeck-lifecycle.mjs");
	try {
		await writeFile(emittedPath, buildPiLifecycleExtensionSource(), "utf8");
		const loaded: unknown = await import(pathToFileURL(emittedPath).href);
		if (!loaded || typeof loaded !== "object" || !("default" in loaded) || typeof loaded.default !== "function") {
			throw new Error("Pi lifecycle extension did not export a default initializer.");
		}
		return loaded.default as (pi: PiExtensionApiHarness) => void;
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

interface CaptureLifecycleHooksOptions {
	/** Pass null to simulate a host without the optional extension event bus. */
	events?: null;
	/**
	 * After the expected hooks have arrived, keep waiting this long (real
	 * time) and re-assert the count is still unchanged. Used for negative
	 * assertions that a deferred hook was NOT emitted once the background
	 * wake-grace window (nominally 3s) has fully elapsed.
	 */
	verifyNoFurtherHookForMs?: number;
	afterCapture?: () => Promise<void>;
}

async function captureLifecycleHooks(
	emit: (
		handlers: Map<string, PiEventHandlerHarness>,
		context: PiExtensionContextHarness,
		events: PiLifecycleEventsBusHarness,
	) => void,
	expectedCount: number,
	options: CaptureLifecycleHooksOptions = {},
): Promise<string[][]> {
	const harness = createPiLifecycleClockHarness({ bus: options.events !== null, realClock: true });
	await harness.boot();
	try {
		emit(harness.handlers, harness.context, harness.bus);
		// Count observations are an independent metadata-only lane; these legacy
		// assertions intentionally describe the foreground lifecycle hooks.
		const lifecycleCalls = () =>
			harness.calls.filter((args) => flagValue(args, "--hook-event-name") !== "BackgroundSubagentCount");
		await vi.waitFor(() => expect(lifecycleCalls()).toHaveLength(expectedCount), { timeout: 10_000 });
		if (options.verifyNoFurtherHookForMs) {
			await new Promise((resolve) => setTimeout(resolve, options.verifyNoFurtherHookForMs));
			expect(lifecycleCalls()).toHaveLength(expectedCount);
		}
		await options.afterCapture?.();
		return lifecycleCalls();
	} finally {
		await harness.dispose();
	}
}

describe("Pi lifecycle extension source", () => {
	it("emits the runtime asset with only the launch environment placeholders substituted", () => {
		const assetSource = readPiLifecycleRuntimeAsset();
		const source = buildPiLifecycleExtensionSource();

		expect(assetSource.split(HOOK_COMMAND_ENV_PLACEHOLDER)).toHaveLength(2);
		expect(assetSource.split(HOOK_HTTP_URL_ENV_PLACEHOLDER)).toHaveLength(2);
		expect(assetSource.split(WORKTREE_TRUST_SCOPE_ENV_PLACEHOLDER)).toHaveLength(2);
		expect(assetSource).not.toContain(QUARTERDECK_PI_HOOK_COMMAND_ENV);
		expect(source).toBe(
			assetSource
				.replace(HOOK_COMMAND_ENV_PLACEHOLDER, QUARTERDECK_PI_HOOK_COMMAND_ENV)
				.replace(HOOK_HTTP_URL_ENV_PLACEHOLDER, QUARTERDECK_PI_HOOK_HTTP_URL_ENV)
				.replace(WORKTREE_TRUST_SCOPE_ENV_PLACEHOLDER, QUARTERDECK_PI_WORKTREE_TRUST_SCOPE_ENV)
				.replace(
					'from "./pi-live-settings.runtime.js"',
					`from ${JSON.stringify(new URL("../../../src/terminal/pi-live-settings.runtime.js", import.meta.url).href)}`,
				)
				.replace(
					'from "../commands/hook-metadata.js"',
					`from ${JSON.stringify(new URL("../../../src/commands/hook-metadata.ts", import.meta.url).href)}`,
				)
				.replace(
					'from "../hook-reliable-delivery.js"',
					`from ${JSON.stringify(new URL("../../../src/hook-reliable-delivery.ts", import.meta.url).href)}`,
				)
				.replace(
					'from "../hook-delivery-order.js"',
					`from ${JSON.stringify(new URL("../../../src/hook-delivery-order.ts", import.meta.url).href)}`,
				),
		);
		expect(source).toContain(`const HOOK_COMMAND_ENV = "${QUARTERDECK_PI_HOOK_COMMAND_ENV}";`);
		expect(source).toContain(`const HOOK_HTTP_URL_ENV = "${QUARTERDECK_PI_HOOK_HTTP_URL_ENV}";`);
		expect(source).not.toContain(HOOK_COMMAND_ENV_PLACEHOLDER);
		expect(source).not.toContain(HOOK_HTTP_URL_ENV_PLACEHOLDER);
		expect(source).not.toContain(WORKTREE_TRUST_SCOPE_ENV_PLACEHOLDER);
	});

	it("keeps its hardcoded HTTP header and identity/credential env names in sync with hook-http-channel.ts and hook-runtime-context.ts", () => {
		const source = buildPiLifecycleExtensionSource();

		expect(source).toContain(`const HOOK_HTTP_TOKEN_ENV = "${QUARTERDECK_HOOK_HTTP_TOKEN_ENV}";`);
		expect(source).toContain(`const HOOK_HTTP_TASK_ID_ENV = "${QUARTERDECK_HOOK_TASK_ID_ENV}";`);
		expect(source).toContain(`const HOOK_HTTP_PROJECT_ID_ENV = "${QUARTERDECK_HOOK_PROJECT_ID_ENV}";`);
		expect(source).toContain(
			`const HOOK_HTTP_SESSION_INSTANCE_ID_ENV = "${QUARTERDECK_HOOK_SESSION_INSTANCE_ID_ENV}";`,
		);
		expect(source).toContain(`const HOOK_HTTP_TOKEN_HEADER = "${HOOK_HTTP_TOKEN_HEADER}";`);
		expect(source).toContain(`const HOOK_HTTP_TASK_ID_HEADER = "${HOOK_HTTP_TASK_ID_HEADER}";`);
		expect(source).toContain(`const HOOK_HTTP_PROJECT_ID_HEADER = "${HOOK_HTTP_PROJECT_ID_HEADER}";`);
		expect(source).toContain(
			`const HOOK_HTTP_SESSION_INSTANCE_ID_HEADER = "${HOOK_HTTP_SESSION_INSTANCE_ID_HEADER}";`,
		);
	});

	it("keeps the runtime asset and emitted extension parseable by Node", async () => {
		const assetPath = fileURLToPath(PI_LIFECYCLE_RUNTIME_ASSET_URL);
		const tempDir = await mkdtemp(join(tmpdir(), "quarterdeck-pi-extension-"));
		const emittedPath = join(tempDir, "quarterdeck-lifecycle.mjs");

		try {
			await writeFile(emittedPath, buildPiLifecycleExtensionSource(), "utf8");

			expectNodeSyntaxCheck(assetPath);
			expectNodeSyntaxCheck(emittedPath);
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	it("uses the shared in-process publication client without a durable subprocess timeout", () => {
		const source = buildPiLifecycleExtensionSource();
		expect(source).toContain("publishReliableHook(request)");
		expect(source).toContain("deliverPublishedHook(handle, { signal: deliveryAbortController.signal })");
		expect(source).not.toContain("DURABLE_HOOK_TIMEOUT_MS");
		expect(source).not.toContain("waitForExit");
	});

	it("registers the Pi lifecycle events Quarterdeck maps into hook state", () => {
		const source = buildPiLifecycleExtensionSource();
		const eventNames = [
			"session_start",
			"session_shutdown",
			"session_before_switch",
			"session_before_fork",
			"agent_start",
			"agent_end",
			"agent_settled",
			"tool_execution_start",
			"tool_execution_update",
			"tool_execution_end",
		];

		for (const eventName of eventNames) {
			expect(source).toContain(`pi.on("${eventName}"`);
		}
	});

	it("serializes durable state hooks so lifecycle transitions cannot overtake each other", () => {
		const source = buildPiLifecycleExtensionSource();

		expect(source).toContain("durableHookQueue: Promise.resolve(),");
		expect(source).toContain("function enqueueDurableHook");
		expect(source).toContain("publicationQueue: Promise.resolve(),");
		expect(source).toContain("handle = await publishReliableHook(request);");
		expect(listenerBlock(source, "session_start")).toMatch(/enqueueDurableHook\(\s*"activity"/);
		expect(listenerBlock(source, "agent_start")).toMatch(/enqueueDurableHook\(\s*"to_in_progress"/);
		expect(listenerBlock(source, "agent_end")).toMatch(/enqueueDurableHook\(\s*"activity"/);
		expect(listenerBlock(source, "agent_settled")).toMatch(/enqueueDurableHook\(\s*"to_review"/);
		expect(listenerBlock(source, "agent_settled")).toMatch(
			/hookEventName: aborted \? "Interrupt" : failed \? "StopFailure" : "AgentSettled"/,
		);
	});

	it("freezes each queued saved source path without truncating long custom profile paths", async () => {
		const firstPath = `/custom/My  Repo\t/${"profile/".repeat(100)}first.jsonl`;
		const secondPath = "/other/Two  Spaces\t/second.jsonl";
		const calls = await captureLifecycleHooks((handlers, context) => {
			context.sessionManager.getSessionFile = () => firstPath;
			handlers.get("session_start")?.({}, context);
			context.sessionManager.getSessionFile = () => secondPath;
			handlers.get("agent_start")?.({}, context);
		}, 2);
		expect(flagValue(calls[0], "--transcript-path")).toBe(firstPath);
		expect(flagValue(calls[1], "--transcript-path")).toBe(secondPath);
	});

	it("freezes each queued hook to the run identity active when it was enqueued", async () => {
		const calls = await captureLifecycleHooks((handlers, context) => {
			handlers.get("session_start")?.({}, context);
			handlers.get("agent_start")?.({}, context);
			handlers.get("agent_start")?.({}, context);
		}, 3);
		expect(calls[0]).not.toContain("--turn-id");
		const turnIds = calls.slice(1).map((args) => args[args.indexOf("--turn-id") + 1]);
		expect(turnIds).toEqual([expect.any(String), expect.any(String)]);
		expect(turnIds[0]).not.toBe(turnIds[1]);
	});

	it.each([false, true])(
		"preserves bounded Markdown reply flags (truncated=%s) with compact activity",
		async (truncated) => {
			const markdown = [
				"**Read:** the updated files.",
				"",
				"- First item",
				"  - Nested item",
				"",
				"```ts",
				"function example() {",
				"  return true;",
				"}",
				"```",
			].join("\n");
			const text = truncated ? `${markdown}\n${"x".repeat(1_000)}` : markdown;
			const expected = truncated ? `${text.slice(0, 800)}…` : text;
			const calls = await captureLifecycleHooks((handlers, context) => {
				handlers.get("agent_start")?.({}, context);
				handlers.get("agent_end")?.(
					{
						messages: [
							{
								role: "assistant",
								content: [{ type: "text", text: `\r\n${text.replaceAll("\n", "\r\n")}\r\n` }],
							},
						],
					},
					context,
				);
				handlers.get("agent_settled")?.({ aborted: false }, context);
			}, 3);
			expect(flagValue(calls[2], "--final-message")).toBe(expected);
			const summary = truncated ? `${text.slice(0, 600)}...` : text;
			const activity = `Final: ${summary}`.replace(/\s+/g, " ").trim();
			expect(flagValue(calls[2], "--activity-text")).toBe(
				activity.length > 600 ? `${activity.slice(0, 600)}...` : activity,
			);
		},
	);

	it.each([false, true])(
		"reports aborted=%s settlement without promoting interrupted output to completion",
		async (aborted) => {
			const calls = await captureLifecycleHooks((handlers, context) => {
				handlers.get("agent_start")?.({}, context);
				handlers.get("agent_end")?.(
					{ messages: [{ role: "assistant", content: [{ type: "text", text: "Partial response" }] }] },
					context,
				);
				handlers.get("agent_settled")?.({ aborted }, context);
			}, 3);
			const start = calls[0];
			const settled = calls[2];
			expect(settled).toContain("ingest");
			expect(settled[settled.indexOf("--event") + 1]).toBe("to_review");
			expect(settled[settled.indexOf("--hook-event-name") + 1]).toBe(aborted ? "Interrupt" : "AgentSettled");
			expect(settled[settled.indexOf("--turn-id") + 1]).toBe(start[start.indexOf("--turn-id") + 1]);
			expect(settled[settled.indexOf("--session-id") + 1]).toBe("pi-session-1");
			if (aborted) {
				expect(settled).not.toContain("--final-message");
				expect(settled).not.toContain("Partial response");
			} else {
				expect(settled[settled.indexOf("--final-message") + 1]).toBe("Partial response");
			}
		},
	);

	it.each([false, true])("distinguishes final errors from recovered retries (recovered=%s)", async (recovered) => {
		const calls = await captureLifecycleHooks(
			(handlers, context) => {
				handlers.get("agent_start")?.({}, context);
				handlers.get("agent_end")?.(
					{
						messages: [
							{
								role: "assistant",
								content: [{ type: "text", text: "Earlier reasoning" }],
								stopReason: "toolUse",
							},
							{
								role: "assistant",
								content: [],
								stopReason: "error",
								errorMessage: "Synthetic provider failure",
							},
						],
					},
					context,
				);
				if (recovered) {
					handlers.get("agent_start")?.({}, context);
					handlers.get("agent_end")?.(
						{
							messages: [
								{
									role: "assistant",
									content: [{ type: "text", text: "Recovered result" }],
									stopReason: "stop",
								},
							],
						},
						context,
					);
				}
				handlers.get("agent_settled")?.({ aborted: false }, context);
			},
			recovered ? 5 : 3,
		);
		const settled = calls.at(-1);
		expect(settled).toBeDefined();
		if (!settled) throw new Error("Missing settlement hook");
		expect(settled[settled.indexOf("--hook-event-name") + 1]).toBe(recovered ? "AgentSettled" : "StopFailure");
		if (recovered) expect(settled[settled.indexOf("--final-message") + 1]).toBe("Recovered result");
		else expect(settled).not.toContain("--final-message");
	});

	it("does not emit hook processes for high-volume tool execution updates", () => {
		const source = buildPiLifecycleExtensionSource();
		const block = listenerBlock(source, "tool_execution_update");

		expect(block).toContain("rememberToolInput(event);");
		expect(block).not.toContain("emitQuarterdeckHook");
		expect(block).not.toContain("enqueueDurableHook");
	});

	it("caches tool input so end events can report summaries without args", () => {
		const source = buildPiLifecycleExtensionSource();
		const startBlock = listenerBlock(source, "tool_execution_start");
		const updateBlock = listenerBlock(source, "tool_execution_update");
		const endBlock = listenerBlock(source, "tool_execution_end");

		expect(source).toContain("const toolInputsById = new Map();");
		expect(startBlock).toContain("const toolInput = rememberToolInput(event);");
		expect(updateBlock).toContain("rememberToolInput(event);");
		expect(endBlock).toContain("const toolInput = resolveToolInput(event);");
		expect(endBlock).toContain("forgetToolInput(event);");
	});

	it("leaves tool execution to Pi and registers launch-scoped project trust", async () => {
		const initialize = await loadPiLifecycleExtension();
		const handlers = new Map<string, PiEventHandlerHarness>();
		initialize({ on: (eventName, handler) => handlers.set(eventName, handler) });
		expect(handlers.has("tool_call")).toBe(false);
		expect(handlers.has("project_trust")).toBe(true);
		expect(handlers.has("input")).toBe(false);
		expect(handlers.has("tool_execution_start")).toBe(true);
		expect(handlers.has("agent_settled")).toBe(true);
	});
});

describe("Pi session-only worktree trust", () => {
	afterEach(() => vi.unstubAllEnvs());

	async function prepareTrustHandler(scope: string | undefined): Promise<PiEventHandlerHarness> {
		vi.stubEnv(QUARTERDECK_PI_WORKTREE_TRUST_SCOPE_ENV, scope);
		vi.stubEnv(QUARTERDECK_HOOK_TASK_ID_ENV, "task-pi");
		vi.stubEnv(QUARTERDECK_HOOK_PROJECT_ID_ENV, "project-pi");
		vi.stubEnv(QUARTERDECK_HOOK_SESSION_INSTANCE_ID_ENV, "launch-pi");
		return await initializeTrustHandler();
	}

	async function initializeTrustHandler(): Promise<PiEventHandlerHarness> {
		const initialize = await loadPiLifecycleExtension();
		const handlers = new Map<string, PiEventHandlerHarness>();
		initialize({ on: (eventName, handler) => handlers.set(eventName, handler) });
		const handler = handlers.get("project_trust");
		if (!handler) throw new Error("Expected project_trust handler.");
		return handler;
	}

	function context(cwd?: string): PiExtensionContextHarness {
		return { cwd, ui: { notify: vi.fn() }, sessionManager: { getSessionId: () => "pi-session" } };
	}

	it("trusts only the exact canonical launch checkout without remembering, including a reload", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "quarterdeck-pi-trust-"));
		try {
			const scope = await realpath(tempDir);
			const handler = await prepareTrustHandler(scope);
			expect(await handler({ cwd: scope }, context(scope))).toEqual({ trusted: "yes", remember: false });
			// Later env mutation cannot move this extension's launch authority.
			vi.stubEnv(QUARTERDECK_PI_WORKTREE_TRUST_SCOPE_ENV, join(scope, "other"));
			expect(await handler({ cwd: scope }, context(scope))).toEqual({ trusted: "yes", remember: false });
			vi.stubEnv(QUARTERDECK_PI_WORKTREE_TRUST_SCOPE_ENV, scope);
			const reloadedHandler = await initializeTrustHandler();
			expect(await reloadedHandler({ cwd: scope }, context(scope))).toEqual({ trusted: "yes", remember: false });
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	it("defers when scope or any managed launch identity is missing", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "quarterdeck-pi-trust-"));
		try {
			const scope = await realpath(tempDir);
			const noScope = await prepareTrustHandler(undefined);
			expect(await noScope({ cwd: scope }, context(scope))).toEqual({ trusted: "undecided" });
			for (const key of [
				QUARTERDECK_HOOK_TASK_ID_ENV,
				QUARTERDECK_HOOK_PROJECT_ID_ENV,
				QUARTERDECK_HOOK_SESSION_INSTANCE_ID_ENV,
			]) {
				await prepareTrustHandler(scope);
				vi.stubEnv(key, " ");
				const handler = await initializeTrustHandler();
				expect(await handler({ cwd: scope }, context(scope))).toEqual({ trusted: "undecided" });
			}
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	it("defers for other directories, children, sibling prefixes, or conflicting event/context cwd", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "quarterdeck-pi-trust-"));
		try {
			const scope = join(await realpath(tempDir), "worktree");
			await mkdir(join(scope, "child"), { recursive: true });
			await mkdir(`${scope}-sibling`);
			const handler = await prepareTrustHandler(scope);
			for (const cwd of [tempDir, join(scope, "child"), `${scope}-sibling`, join(scope, "absent")]) {
				expect(await handler({ cwd }, context(cwd))).toEqual({ trusted: "undecided" });
				expect(await handler({ cwd: scope }, context(cwd))).toEqual({ trusted: "undecided" });
				expect(await handler({ cwd }, context(scope))).toEqual({ trusted: "undecided" });
			}
			expect(await handler({ cwd: scope }, context())).toEqual({ trusted: "undecided" });
			expect(await handler({}, context(scope))).toEqual({ trusted: "undecided" });
			expect(await handler({ cwd: "." }, context(scope))).toEqual({ trusted: "undecided" });
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	it("accepts aliases of the same checkout but rejects deleted or symlink-redirected launch paths", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "quarterdeck-pi-trust-"));
		try {
			const root = await realpath(tempDir);
			const scope = join(root, "worktree");
			const outside = join(root, "outside");
			const alias = join(root, "alias");
			await mkdir(scope);
			await mkdir(outside);
			await symlink(scope, alias, process.platform === "win32" ? "junction" : "dir");
			const handler = await prepareTrustHandler(scope);
			expect(await handler({ cwd: alias }, context(alias))).toEqual({ trusted: "yes", remember: false });
			await rename(scope, join(root, "original"));
			expect(await handler({ cwd: scope }, context(scope))).toEqual({ trusted: "undecided" });
			await symlink(outside, scope, process.platform === "win32" ? "junction" : "dir");
			expect(await handler({ cwd: scope }, context(scope))).toEqual({ trusted: "undecided" });
			expect(await handler({ cwd: outside }, context(outside))).toEqual({ trusted: "undecided" });
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});
});

// Mirrors the pi-subagents contract (see plan): the shared `pi.events` bus
// carries `"subagent:async-started"` / `"subagent:async-complete"` so a
// background worker can keep a Pi task out of Review while the main agent
// has already settled. These literal channel names and the 3s wake-grace
// window are part of the cross-implementation contract with
// `pi-lifecycle-extension.runtime.js`.
const SUBAGENT_ASYNC_STARTED_EVENT = "subagent:async-started";
const SUBAGENT_ASYNC_COMPLETE_EVENT = "subagent:async-complete";
const BACKGROUND_WAKE_GRACE_MS = 3_000;

describe("Pi lifecycle extension background subagent handling", () => {
	it("defers settlement to a durable AgentSettledBackgroundPending activity while a background run is pending, then flushes to_review once it completes", async () => {
		const calls = await captureLifecycleHooks((handlers, context, events) => {
			handlers.get("agent_start")?.({}, context);
			events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "bg-1" });
			handlers.get("agent_end")?.(
				{ messages: [{ role: "assistant", content: [{ type: "text", text: "All done" }] }] },
				context,
			);
			handlers.get("agent_settled")?.({ aborted: false }, context);
			events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { id: "bg-1" });
		}, 4);

		const start = calls[0];
		const pending = calls[2];
		const flushed = calls[3];
		if (!start || !pending || !flushed) throw new Error("Missing expected hook calls");

		expect(flagValue(pending, "--event")).toBe("activity");
		expect(flagValue(pending, "--hook-event-name")).toBe("AgentSettledBackgroundPending");
		// A final message the agent already produced (e.g. a question) stays
		// visible alongside the pending-background notice.
		expect(flagValue(pending, "--activity-text")).toMatch(/^1 background subagent running · Final: All done$/);
		expect(flagValue(pending, "--turn-id")).toBe(flagValue(start, "--turn-id"));
		expect(flagValue(pending, "--final-message")).toBe("All done");

		expect(flagValue(flushed, "--event")).toBe("to_review");
		expect(flagValue(flushed, "--hook-event-name")).toBe("AgentSettled");
		expect(flagValue(flushed, "--turn-id")).toBe(flagValue(start, "--turn-id"));
		expect(flagValue(flushed, "--session-id")).toBe("pi-session-1");
		expect(flagValue(flushed, "--final-message")).toBe("All done");
	});

	it("drops the deferred settlement when a new agent_start arrives within the wake-grace window, so the old run never gets a late to_review", async () => {
		const calls = await captureLifecycleHooks(
			(handlers, context, events) => {
				handlers.get("agent_start")?.({}, context);
				events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "bg-1" });
				handlers.get("agent_end")?.(
					{ messages: [{ role: "assistant", content: [{ type: "text", text: "Partial" }] }] },
					context,
				);
				handlers.get("agent_settled")?.({ aborted: false }, context);
				events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { id: "bg-1" });
				handlers.get("agent_start")?.({}, context);
			},
			4,
			// Negative assertion: wait past the wake-grace window and confirm no
			// 5th (stale, deferred) to_review ever arrives for the old run.
			{ verifyNoFurtherHookForMs: BACKGROUND_WAKE_GRACE_MS + 1_000 },
		);

		const firstStart = calls[0];
		const secondStart = calls[3];
		if (!firstStart || !secondStart) throw new Error("Missing expected hook calls");

		expect(flagValue(secondStart, "--event")).toBe("to_in_progress");
		expect(flagValue(secondStart, "--hook-event-name")).toBe("AgentStart");
		expect(flagValue(secondStart, "--turn-id")).not.toBe(flagValue(firstStart, "--turn-id"));
		expect(calls.some((args) => flagValue(args, "--event") === "to_review")).toBe(false);
	});

	it("still emits an immediate to_review Interrupt on an aborted settle even with a background run pending", async () => {
		const calls = await captureLifecycleHooks((handlers, context, events) => {
			handlers.get("agent_start")?.({}, context);
			events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "bg-1" });
			handlers.get("agent_settled")?.({ aborted: true }, context);
		}, 2);

		const settled = calls[1];
		if (!settled) throw new Error("Missing settlement hook");
		expect(flagValue(settled, "--event")).toBe("to_review");
		expect(flagValue(settled, "--hook-event-name")).toBe("Interrupt");
		expect(settled).not.toContain("--final-message");
	});

	it("ends the deferred run with an Interrupt when an abort settles before the next agent_start", async () => {
		const calls = await captureLifecycleHooks(
			(handlers, context, events) => {
				handlers.get("agent_start")?.({}, context);
				events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "bg-1" });
				handlers.get("agent_settled")?.({ aborted: false }, context);
				// Pi can abort a starting run before agent_start and still settle it.
				handlers.get("agent_settled")?.({ aborted: true }, context);
				events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { id: "bg-1" });
			},
			3,
			{ verifyNoFurtherHookForMs: BACKGROUND_WAKE_GRACE_MS + 1_000 },
		);

		const start = calls[0];
		const interrupted = calls[2];
		if (!start || !interrupted) throw new Error("Missing expected hook calls");
		expect(flagValue(interrupted, "--event")).toBe("to_review");
		expect(flagValue(interrupted, "--hook-event-name")).toBe("Interrupt");
		expect(flagValue(interrupted, "--turn-id")).toBe(flagValue(start, "--turn-id"));
	});

	it("ignores an async-started event reported for a different Pi session, including a mismatching session file path", async () => {
		const calls = await captureLifecycleHooks((handlers, context, events) => {
			handlers.get("agent_start")?.({}, context);
			// Neither form (plain id nor pi-subagents' preferred session-file
			// path) matches this harness's session, so this must be ignored
			// even though it looks like a legitimate file-path identity.
			events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "bg-1", sessionId: "/sessions/some-other-session.json" });
			handlers.get("agent_end")?.(
				{ messages: [{ role: "assistant", content: [{ type: "text", text: "Done" }] }] },
				context,
			);
			handlers.get("agent_settled")?.({ aborted: false }, context);
		}, 3);

		const settled = calls[2];
		if (!settled) throw new Error("Missing settlement hook");
		expect(flagValue(settled, "--event")).toBe("to_review");
		expect(flagValue(settled, "--hook-event-name")).toBe("AgentSettled");
		expect(flagValue(settled, "--final-message")).toBe("Done");
	});

	it("behaves exactly as today when the Pi host has no pi.events bus", async () => {
		const calls = await captureLifecycleHooks(
			(handlers, context) => {
				handlers.get("agent_start")?.({}, context);
				handlers.get("agent_end")?.(
					{ messages: [{ role: "assistant", content: [{ type: "text", text: "Done" }] }] },
					context,
				);
				handlers.get("agent_settled")?.({ aborted: false }, context);
			},
			3,
			{ events: null },
		);

		const settled = calls[2];
		if (!settled) throw new Error("Missing settlement hook");
		expect(flagValue(settled, "--event")).toBe("to_review");
		expect(flagValue(settled, "--hook-event-name")).toBe("AgentSettled");
		expect(flagValue(settled, "--final-message")).toBe("Done");
	});

	it("clears tracked background runs on session_start, so a later settlement is not deferred", async () => {
		const calls = await captureLifecycleHooks((handlers, context, events) => {
			handlers.get("agent_start")?.({}, context);
			events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "bg-1" });
			handlers.get("session_start")?.({}, context);
			handlers.get("agent_start")?.({}, context);
			handlers.get("agent_end")?.(
				{ messages: [{ role: "assistant", content: [{ type: "text", text: "Done" }] }] },
				context,
			);
			handlers.get("agent_settled")?.({ aborted: false }, context);
		}, 5);

		const settled = calls[4];
		if (!settled) throw new Error("Missing settlement hook");
		expect(flagValue(settled, "--event")).toBe("to_review");
		expect(flagValue(settled, "--hook-event-name")).toBe("AgentSettled");
		expect(flagValue(settled, "--final-message")).toBe("Done");
	});

	it("flushes a deferred Review (with its captured turn/session identity) before clearing tracking on session_start, instead of silently losing it", async () => {
		const calls = await captureLifecycleHooks((handlers, context, events) => {
			handlers.get("agent_start")?.({}, context);
			events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "bg-1" });
			handlers.get("agent_settled")?.({ aborted: false }, context);
			// Reload/session replacement arrives before the background run
			// ever completes. The previous turn's deferred Review must still
			// be recorded, not dropped, before the new session's own hook.
			handlers.get("session_start")?.({}, context);
		}, 4);

		const start = calls[0];
		const flushed = calls[2];
		const newSessionMeta = calls[3];
		if (!start || !flushed || !newSessionMeta) throw new Error("Missing expected hook calls");

		expect(flagValue(flushed, "--event")).toBe("to_review");
		expect(flagValue(flushed, "--hook-event-name")).toBe("AgentSettled");
		expect(flagValue(flushed, "--turn-id")).toBe(flagValue(start, "--turn-id"));
		expect(flagValue(flushed, "--session-id")).toBe("pi-session-1");

		expect(flagValue(newSessionMeta, "--event")).toBe("activity");
		expect(flagValue(newSessionMeta, "--hook-event-name")).toBe("session_meta");
	});

	it("flushes a deferred Review before clearing tracking on session_shutdown", async () => {
		const calls = await captureLifecycleHooks((handlers, context, events) => {
			handlers.get("agent_start")?.({}, context);
			events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "bg-1" });
			handlers.get("agent_settled")?.({ aborted: false }, context);
			handlers.get("session_shutdown")?.({}, context);
		}, 3);

		const start = calls[0];
		const flushed = calls[2];
		if (!start || !flushed) throw new Error("Missing expected hook calls");
		expect(flagValue(flushed, "--event")).toBe("to_review");
		expect(flagValue(flushed, "--hook-event-name")).toBe("AgentSettled");
		expect(flagValue(flushed, "--turn-id")).toBe(flagValue(start, "--turn-id"));
	});

	it("tracks an async-started run reported with pi-subagents' preferred session-file identity, not just getSessionId()", async () => {
		// pi-subagents resolves its own current-session id as
		// `sessionManager.getSessionFile() ?? getSessionId()`, so the
		// sessionId on its events is often this file-path form. The default
		// test context's getSessionFile() returns "/sessions/pi-session-1.json".
		const calls = await captureLifecycleHooks((handlers, context, events) => {
			handlers.get("agent_start")?.({}, context);
			events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "bg-1", sessionId: "/sessions/pi-session-1.json" });
			handlers.get("agent_settled")?.({ aborted: false }, context);
			events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { id: "bg-1", triggerTurn: false });
		}, 3);

		const pending = calls[1];
		const flushed = calls[2];
		if (!pending || !flushed) throw new Error("Missing expected hook calls");
		expect(flagValue(pending, "--hook-event-name")).toBe("AgentSettledBackgroundPending");
		expect(flagValue(flushed, "--event")).toBe("to_review");
		expect(flagValue(flushed, "--hook-event-name")).toBe("AgentSettled");
	});

	it("flushes the deferred Review promptly, without waiting out the wake-grace window, when the final completion signals no wake turn is coming", async () => {
		const calls = await captureLifecycleHooks((handlers, context, events) => {
			handlers.get("agent_start")?.({}, context);
			events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "bg-1" });
			handlers.get("agent_settled")?.({ aborted: false }, context);
			// triggerTurn: false (or intercomDelivered: true) means pi-subagents
			// is not about to wake the parent with a fresh turn, so there is no
			// reason to wait out the wake-grace window at all.
			events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { id: "bg-1", triggerTurn: false });
			// A synchronous agent_start would cancel a grace-deferred flush, so the
			// Review only lands before it if the flush was immediate (no timing bound).
			handlers.get("agent_start")?.({}, context);
		}, 4);

		const flushed = calls[2];
		if (!flushed) throw new Error("Missing flushed hook call");
		expect(flagValue(flushed, "--event")).toBe("to_review");
		expect(flagValue(flushed, "--hook-event-name")).toBe("AgentSettled");
		expect(flagValue(calls[3] ?? [], "--event")).toBe("to_in_progress");
	});

	it("keeps a deferred Review waiting past the wake-grace window while ctx.isIdle() reports Pi still busy, until a new agent_start supersedes it", async () => {
		const busyContext: PiExtensionContextHarness = {
			ui: { notify: vi.fn() },
			sessionManager: {
				getSessionId: () => "pi-session-1",
				getSessionFile: () => "/sessions/pi-session-1.json",
			},
			isIdle: () => false,
		};
		const calls = await captureLifecycleHooks(
			(handlers, _context, events) => {
				handlers.get("agent_start")?.({}, busyContext);
				events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "bg-1" });
				handlers.get("agent_settled")?.({ aborted: false }, busyContext);
				events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { id: "bg-1" });
				// Scheduled past one full wake-grace window: if the idle check
				// were not re-arming the timer, a (bugged) premature flush would
				// already have landed as call #3 by the time this fires.
				setTimeout(() => {
					handlers.get("agent_start")?.({}, busyContext);
				}, BACKGROUND_WAKE_GRACE_MS + 500);
			},
			3,
			{ verifyNoFurtherHookForMs: BACKGROUND_WAKE_GRACE_MS + 1_000 },
		);

		const secondStart = calls[2];
		if (!secondStart) throw new Error("Missing expected second agent_start hook call");
		expect(flagValue(secondStart, "--event")).toBe("to_in_progress");
		expect(flagValue(secondStart, "--hook-event-name")).toBe("AgentStart");
		expect(calls.some((args) => flagValue(args, "--event") === "to_review")).toBe(false);
	});

	it("drops a workflow coordinator's tracked children once the coordinator itself completes", async () => {
		const calls = await captureLifecycleHooks((handlers, context, events) => {
			handlers.get("agent_start")?.({}, context);
			events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "wf-1", mode: "workflow" });
			events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "wf-1-child", mode: "chain", parentWorkflowRunId: "wf-1" });
			handlers.get("agent_settled")?.({ aborted: false }, context);
			// Completing only the coordinator (never the child) must still
			// unblock the deferred Review: the child is dropped as part of the
			// coordinator's own cleanup rather than held forever.
			events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { id: "wf-1", mode: "workflow", triggerTurn: false });
		}, 3);

		const pending = calls[1];
		const flushed = calls[2];
		if (!pending || !flushed) throw new Error("Missing expected hook calls");
		// The workflow coordinator itself is excluded from the displayed
		// count; only its one leaf child is counted.
		expect(flagValue(pending, "--activity-text")).toBe("1 background subagent running");
		expect(flagValue(flushed, "--event")).toBe("to_review");
		expect(flagValue(flushed, "--hook-event-name")).toBe("AgentSettled");
	});

	it("drops tracked children when an unannounced workflow coordinator completes", async () => {
		const calls = await captureLifecycleHooks((handlers, context, events) => {
			handlers.get("agent_start")?.({}, context);
			// A detached foreground workflow never emits async-started for itself.
			events.emit(SUBAGENT_ASYNC_STARTED_EVENT, { id: "wf-1-child", parentWorkflowRunId: "wf-1" });
			handlers.get("agent_settled")?.({ aborted: false }, context);
			events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { id: "wf-1", mode: "workflow", triggerTurn: false });
		}, 3);

		const flushed = calls[2];
		if (!flushed) throw new Error("Missing flushed hook call");
		expect(flagValue(flushed, "--event")).toBe("to_review");
		expect(flagValue(flushed, "--hook-event-name")).toBe("AgentSettled");
	});
});

interface CapturedHookHttpRequest {
	method: string | undefined;
	url: string | undefined;
	headers: IncomingMessage["headers"];
	body: Record<string, unknown>;
}

/** Starts a local loopback server that records every POST it receives, mirroring `/api/hooks/notify`. */
async function startHookHttpServer(): Promise<{
	url: string;
	requests: CapturedHookHttpRequest[];
	close: () => Promise<void>;
}> {
	const requests: CapturedHookHttpRequest[] = [];
	const server: Server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const bodyText = Buffer.concat(chunks).toString("utf8");
			requests.push({
				method: req.method,
				url: req.url,
				headers: req.headers,
				body: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {},
			});
			res.writeHead(204, { "Cache-Control": "no-store" });
			res.end();
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/api/hooks/notify`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

describe("Pi lifecycle extension best-effort HTTP delivery", () => {
	it("POSTs best-effort tool activity to loopback while lifecycle hooks publish in-process", async () => {
		const httpServer = await startHookHttpServer();
		const originalEnv = {
			url: process.env[QUARTERDECK_PI_HOOK_HTTP_URL_ENV],
			token: process.env[QUARTERDECK_HOOK_HTTP_TOKEN_ENV],
			taskId: process.env[QUARTERDECK_HOOK_TASK_ID_ENV],
			projectId: process.env[QUARTERDECK_HOOK_PROJECT_ID_ENV],
			sessionInstanceId: process.env[QUARTERDECK_HOOK_SESSION_INSTANCE_ID_ENV],
		};
		process.env[QUARTERDECK_PI_HOOK_HTTP_URL_ENV] = httpServer.url;
		process.env[QUARTERDECK_HOOK_HTTP_TOKEN_ENV] = "test-token";
		process.env[QUARTERDECK_HOOK_TASK_ID_ENV] = "task-http";
		process.env[QUARTERDECK_HOOK_PROJECT_ID_ENV] = "project-http";
		process.env[QUARTERDECK_HOOK_SESSION_INSTANCE_ID_ENV] = "instance-http";
		const sessionFilePath = "/sessions/My  Repo\t/pi-session-1.json";

		try {
			// Reliable agent_start publishes locally. Tool activity and usage use
			// separate events on the notify endpoint, without spawning a process.
			const activityRequests = () =>
				httpServer.requests.filter((request) => request.url?.includes("?event=activity&"));
			await captureLifecycleHooks(
				(handlers, context) => {
					context.sessionManager.getSessionFile = () => sessionFilePath;
					handlers.get("agent_start")?.({}, context);
					handlers.get("tool_execution_start")?.(
						{ toolName: "Bash", toolCallId: "call-1", args: { command: "npm test" } },
						context,
					);
					handlers.get("tool_execution_end")?.(
						{ toolName: "Bash", toolCallId: "call-1", isError: false },
						context,
					);
				},
				1,
				{
					afterCapture: async () => {
						await vi.waitFor(() => expect(activityRequests()).toHaveLength(2));
					},
				},
			);

			const startRequest = activityRequests().find(
				(request) => request.body.hook_event_name === "ToolExecutionStart",
			);
			const endRequest = activityRequests().find((request) => request.body.hook_event_name === "ToolExecutionEnd");
			if (!startRequest || !endRequest) throw new Error("Missing expected HTTP hook requests");

			for (const request of [startRequest, endRequest]) {
				expect(request.method).toBe("POST");
				const url = new URL(request.url ?? "", "http://localhost");
				expect(url.pathname).toBe("/api/hooks/notify");
				expect(url.searchParams.get("event")).toBe("activity");
				expect(url.searchParams.get("source")).toBe("pi");
				expect(request.headers[HOOK_HTTP_TOKEN_HEADER]).toBe("test-token");
				expect(request.headers[HOOK_HTTP_TASK_ID_HEADER]).toBe("task-http");
				expect(request.headers[HOOK_HTTP_PROJECT_ID_HEADER]).toBe("project-http");
				expect(request.headers[HOOK_HTTP_SESSION_INSTANCE_ID_HEADER]).toBe("instance-http");
				expect(request.body.session_id).toBe("pi-session-1");
				expect(request.body.transcript_path).toBe(sessionFilePath);
				expect(typeof request.body.turn_id).toBe("string");
				expect((request.body.turn_id as string).length).toBeGreaterThan(0);
			}

			expect(startRequest.body).toMatchObject({
				tool_name: "Bash",
				tool_input_summary: "npm test",
				activity_text: "Using Bash: npm test",
				tool_use_id: "call-1",
			});
			expect(endRequest.body).toMatchObject({
				tool_name: "Bash",
				tool_input_summary: "npm test",
				activity_text: "Completed Bash: npm test",
				tool_use_id: "call-1",
			});
		} finally {
			await httpServer.close();
			if (originalEnv.url === undefined) delete process.env[QUARTERDECK_PI_HOOK_HTTP_URL_ENV];
			else process.env[QUARTERDECK_PI_HOOK_HTTP_URL_ENV] = originalEnv.url;
			if (originalEnv.token === undefined) delete process.env[QUARTERDECK_HOOK_HTTP_TOKEN_ENV];
			else process.env[QUARTERDECK_HOOK_HTTP_TOKEN_ENV] = originalEnv.token;
			if (originalEnv.taskId === undefined) delete process.env[QUARTERDECK_HOOK_TASK_ID_ENV];
			else process.env[QUARTERDECK_HOOK_TASK_ID_ENV] = originalEnv.taskId;
			if (originalEnv.projectId === undefined) delete process.env[QUARTERDECK_HOOK_PROJECT_ID_ENV];
			else process.env[QUARTERDECK_HOOK_PROJECT_ID_ENV] = originalEnv.projectId;
			if (originalEnv.sessionInstanceId === undefined) delete process.env[QUARTERDECK_HOOK_SESSION_INSTANCE_ID_ENV];
			else process.env[QUARTERDECK_HOOK_SESSION_INSTANCE_ID_ENV] = originalEnv.sessionInstanceId;
		}
	});

	it("falls back to spawning `hooks notify` for best-effort hooks without a published HTTP URL env", async () => {
		expect(process.env[QUARTERDECK_PI_HOOK_HTTP_URL_ENV]).toBeUndefined();

		const calls = await captureLifecycleHooks((handlers, context) => {
			handlers.get("tool_execution_start")?.(
				{ toolName: "Bash", toolCallId: "call-1", args: { command: "npm test" } },
				context,
			);
		}, 1);

		expect(flagValue(calls[0] ?? [], "--hook-event-name")).toBe("ToolExecutionStart");
		expect(flagValue(calls[0] ?? [], "--tool-name")).toBe("Bash");
	});
});

function assistantUsageEntry(model: string, input: number, output: number, stopReason = "stop") {
	return {
		type: "message",
		message: {
			role: "assistant",
			provider: "synthetic",
			model,
			stopReason,
			usage: { input, output, cacheRead: 1_000, cacheWrite: 1_000 },
		},
	};
}

const usageIdentity = { projectId: "usage-project", taskId: "usage-task", sessionInstanceId: "usage-launch" };

function setUsageEnvironment(url: string) {
	vi.stubEnv(QUARTERDECK_PI_HOOK_HTTP_URL_ENV, url);
	vi.stubEnv(QUARTERDECK_HOOK_HTTP_TOKEN_ENV, "synthetic-usage-token");
}

function createUsageContext(
	context: LifecycleContext,
	entries: Array<Record<string, unknown>>,
	branch: Array<Record<string, unknown>>,
) {
	return {
		...context,
		model: { provider: "synthetic", id: "a", api: "synthetic", contextWindow: 400 },
		getContextUsage: vi.fn<() => { tokens: number | null; contextWindow: number }>(() => ({
			tokens: 90,
			contextWindow: 400,
		})),
		sessionManager: { ...context.sessionManager, getEntries: () => entries, getBranch: () => branch },
	};
}

function expectUsageRequests(requests: CapturedHookHttpRequest[], count: number) {
	return vi.waitFor(() => expect(requests).toHaveLength(count));
}

describe("Pi lifecycle usage snapshots", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("reads persisted foreground entries and recovers missed updates on a bounded heartbeat", async () => {
		const httpServer = await startHookHttpServer();
		setUsageEnvironment(httpServer.url);
		const harness = createPiLifecycleClockHarness({ launchIdentity: usageIdentity });
		const a = assistantUsageEntry("a", 10, 2);
		const adjunct = { input: 500, output: 100 };
		const entries = [
			a,
			assistantUsageEntry("a", 4, 1, "aborted"),
			{ type: "message", message: { role: "toolResult", usage: adjunct } },
			{ type: "branch_summary", usage: adjunct },
			{ type: "compaction", usage: adjunct },
			{ type: "usage", usage: adjunct },
		];
		const context = createUsageContext(harness.context, entries, [a]);
		try {
			await harness.fire("session_start", {}, context);
			await expectUsageRequests(httpServer.requests, 1);
			const sample = httpServer.requests[0];
			expect(sample).toMatchObject({
				method: "POST",
				url: "/api/hooks/notify?event=pi-usage",
				headers: {
					[HOOK_HTTP_TOKEN_HEADER]: "synthetic-usage-token",
					[HOOK_HTTP_PROJECT_ID_HEADER]: usageIdentity.projectId,
					[HOOK_HTTP_TASK_ID_HEADER]: usageIdentity.taskId,
					[HOOK_HTTP_SESSION_INSTANCE_ID_HEADER]: usageIdentity.sessionInstanceId,
				},
			});
			expect(sample?.body).toEqual({
				sequence: 1,
				context: { tokens: 90, window: 400 },
				tokens: { input: 14, output: 3 },
			});

			entries.push(assistantUsageEntry("a", 8, 4, "error"));
			await harness.advance(14_999);
			expect(httpServer.requests).toHaveLength(1);
			await harness.advance(1);
			await expectUsageRequests(httpServer.requests, 2);
			expect(httpServer.requests[1]?.body).toEqual({
				sequence: 2,
				context: { tokens: 90, window: 400 },
				tokens: { input: 22, output: 7 },
			});
			expect(harness.spawn).not.toHaveBeenCalled();
			await harness.fire("session_shutdown");
			await expectUsageRequests(httpServer.requests, 3);
			expect(httpServer.requests[2]?.body).toEqual({ sequence: 3, context: null, tokens: null });
			await harness.advance(30_000);
			expect(httpServer.requests).toHaveLength(3);
		} finally {
			await harness.dispose();
			await httpServer.close();
		}
	});

	it("requires a current assistant basis and rejects a different effective context window", async () => {
		const httpServer = await startHookHttpServer();
		setUsageEnvironment(httpServer.url);
		const harness = createPiLifecycleClockHarness({ launchIdentity: usageIdentity });
		const branch: Array<Record<string, unknown>> = [];
		const context = createUsageContext(harness.context, branch, branch);
		try {
			await harness.fire("session_start", {}, context);
			await expectUsageRequests(httpServer.requests, 1);
			expect(httpServer.requests[0]?.body).toEqual({ sequence: 1, context: null, tokens: null });
			branch.push({ type: "model_change", provider: "synthetic", modelId: "a" });
			await harness.fire("model_select", {}, context);
			await expectUsageRequests(httpServer.requests, 2);
			await harness.advance(15_000);
			await expectUsageRequests(httpServer.requests, 3);
			expect(httpServer.requests[2]?.body).toEqual({ sequence: 3, context: null, tokens: null });

			branch.push(assistantUsageEntry("a", 10, 2));
			context.getContextUsage.mockReturnValue({ tokens: 90, contextWindow: 1_000 });
			await harness.fire("turn_end", {}, context);
			await harness.advance(1_000);
			await expectUsageRequests(httpServer.requests, 4);
			expect(httpServer.requests[3]?.body).toEqual({ sequence: 4, context: null, tokens: { input: 10, output: 2 } });

			// A virtual selection cannot prove its physical model from equality
			// of the reported context window alone.
			context.model.api = "pi-virtual";
			context.getContextUsage.mockReturnValue({ tokens: 90, contextWindow: 400 });
			await harness.advance(15_000);
			await expectUsageRequests(httpServer.requests, 5);
			expect(httpServer.requests[4]?.body).toEqual({ sequence: 5, context: null, tokens: { input: 10, output: 2 } });
		} finally {
			await harness.dispose();
			await httpServer.close();
		}
	});

	it("clears stale model and compaction context and preserves ordering across module reload", async () => {
		const httpServer = await startHookHttpServer();
		setUsageEnvironment(httpServer.url);
		const deliveryRegistry = new Map<string, unknown>();
		const options = { deliveryRegistry, launchIdentity: usageIdentity };
		const first = createPiLifecycleClockHarness(options);
		const a = assistantUsageEntry("a", 10, 2);
		const entries: Array<Record<string, unknown>> = [a];
		const context = createUsageContext(first.context, entries, entries);
		let second: ReturnType<typeof createPiLifecycleClockHarness> | undefined;
		try {
			await first.fire("session_start", {}, context);
			await expectUsageRequests(httpServer.requests, 1);
			context.model.id = "b";
			context.model.contextWindow = 1_000;
			entries.push({ type: "model_change", provider: "synthetic", modelId: "b" });
			context.getContextUsage.mockReturnValue({ tokens: 90, contextWindow: 1_000 });
			await first.fire("model_select", {}, context);
			await expectUsageRequests(httpServer.requests, 2);
			expect(httpServer.requests[1]?.body).toEqual({ sequence: 2, context: null, tokens: { input: 10, output: 2 } });
			await first.advance(15_000);
			await expectUsageRequests(httpServer.requests, 3);
			expect(httpServer.requests[2]?.body.context).toBeNull();

			context.model.id = "a";
			context.model.contextWindow = 400;
			context.getContextUsage.mockReturnValue({ tokens: 90, contextWindow: 400 });
			entries.push({ type: "model_change", provider: "synthetic", modelId: "a" });
			await first.fire("model_select", {}, context);
			await expectUsageRequests(httpServer.requests, 4);
			await first.fire("session_shutdown");
			await expectUsageRequests(httpServer.requests, 5);
			second = createPiLifecycleClockHarness(options);
			await second.fire("session_start", { reason: "reload" }, context);
			await expectUsageRequests(httpServer.requests, 6);
			expect(httpServer.requests[5]?.body).toEqual({ sequence: 6, context: null, tokens: { input: 10, output: 2 } });

			entries.push(assistantUsageEntry("a", 20, 4));
			context.getContextUsage.mockReturnValue({ tokens: 120, contextWindow: 400 });
			await second.fire("turn_end", {}, context);
			await second.fire("agent_settled", {}, context);
			await second.advance(1_000);
			await expectUsageRequests(httpServer.requests, 7);
			expect(httpServer.requests[6]?.body).toEqual({
				sequence: 7,
				context: { tokens: 120, window: 400 },
				tokens: { input: 30, output: 6 },
			});

			await second.fire("session_before_compact", {}, context);
			await expectUsageRequests(httpServer.requests, 8);
			expect(httpServer.requests[7]?.body.context).toBeNull();
			await second.advance(15_000);
			await expectUsageRequests(httpServer.requests, 9);
			expect(httpServer.requests[8]?.body.context).toBeNull();
			entries.push({ type: "compaction", usage: { input: 500, output: 200 } });
			await second.fire("session_compact", {}, context);
			await expectUsageRequests(httpServer.requests, 10);
			await second.advance(15_000);
			await expectUsageRequests(httpServer.requests, 11);
			expect(httpServer.requests[10]?.body).toEqual({
				sequence: 11,
				context: null,
				tokens: { input: 30, output: 6 },
			});
			entries.push(assistantUsageEntry("a", 8, 2));
			context.getContextUsage.mockReturnValue({ tokens: 45, contextWindow: 400 });
			await second.fire("turn_end", {}, context);
			await second.advance(1_000);
			await expectUsageRequests(httpServer.requests, 12);
			expect(httpServer.requests[11]?.body).toEqual({
				sequence: 12,
				context: { tokens: 45, window: 400 },
				tokens: { input: 38, output: 8 },
			});

			await second.fire("session_before_compact", {}, context);
			await expectUsageRequests(httpServer.requests, 13);
			expect(httpServer.requests[12]?.body.context).toBeNull();
			await second.fire("session_compact_failed", { aborted: true }, context);
			await expectUsageRequests(httpServer.requests, 14);
			expect(httpServer.requests[13]?.body).toEqual({
				sequence: 14,
				context: { tokens: 45, window: 400 },
				tokens: { input: 38, output: 8 },
			});
			expect(await second.fire("session_before_switch", {}, context)).toEqual({ cancel: true });
			await expectUsageRequests(httpServer.requests, 15);
			expect(httpServer.requests[14]?.body).toEqual({ sequence: 15, context: null, tokens: null });
			await second.advance(1_000);
			await expectUsageRequests(httpServer.requests, 16);
			expect(httpServer.requests[15]?.body).toEqual({
				sequence: 16,
				context: { tokens: 45, window: 400 },
				tokens: { input: 38, output: 8 },
			});
		} finally {
			await first.dispose();
			await second?.dispose();
			await httpServer.close();
		}
	});
});
