import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopLabDriver } from "../../../scripts/agent-lab/desktop-driver";
import { readDesktopFakeHistory } from "../../../scripts/agent-lab/desktop-fake-history";
import type { DesktopLabFixture } from "../../../scripts/agent-lab/desktop-fixture";
import type * as desktopProcesses from "../../../scripts/agent-lab/desktop-processes";
import { listDesktopProcesses } from "../../../scripts/agent-lab/desktop-processes";
import { readDesktopTaskSession } from "../../../scripts/agent-lab/desktop-session-evidence";
import { exerciseWindowsTaskRelaunch } from "../../../scripts/agent-lab/desktop-windows-task-relaunch";
import type * as fakeReceipts from "../../../scripts/agent-lab/fake-invocation-receipt";
import {
	readFakeInvocationReceipt,
	resolveFakeInvocationReceiptPath,
	writeFakeInvocationReceipt,
} from "../../../scripts/agent-lab/fake-invocation-receipt";
import { getRuntimeDetailTerminalTaskId, type RuntimeTaskSessionSummary } from "../../../src/core/api/task-session";
import { discoverRuntimeOwner } from "../../../src/server/runtime-ownership";

vi.mock("../../../scripts/agent-lab/desktop-driver", () => ({ DesktopLabDriver: vi.fn() }));
vi.mock("../../../scripts/agent-lab/desktop-fake-history", () => ({ readDesktopFakeHistory: vi.fn() }));
vi.mock("../../../scripts/agent-lab/desktop-processes", async (original) => ({
	...(await original<typeof desktopProcesses>()),
	listDesktopProcesses: vi.fn(),
}));
vi.mock("../../../scripts/agent-lab/desktop-session-evidence", () => ({ readDesktopTaskSession: vi.fn() }));
vi.mock("../../../scripts/agent-lab/fake-invocation-receipt", async (original) => ({
	...(await original<typeof fakeReceipts>()),
	readFakeInvocationReceipt: vi.fn(),
}));
vi.mock("../../../src/server/runtime-ownership", () => ({ discoverRuntimeOwner: vi.fn() }));

let root: string;
beforeEach(async () => {
	vi.resetAllMocks();
	root = await mkdtemp(join(tmpdir(), "quarterdeck-cold-start-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

type Fault =
	| "fallback"
	| "unreleased"
	| "lost-task"
	| "manual"
	| "wrong-id"
	| "history"
	| "early-hook"
	| "early-completion"
	| "completion-before-quit"
	| "prompt-replay"
	| "held-replay"
	| "extra-invocation"
	| "changed-prior"
	| "missing-prior"
	| "not-held"
	| "stale-hook"
	| "stabilizing"
	| "replaced-pty"
	| "pending-stale-work"
	| "wrong-workspace"
	| "wrong-generation"
	| "replaced-shell"
	| "surviving-shell"
	| "reused-pid"
	| "launch";

async function scenario(fault?: Fault) {
	const fixture = {
		config: { tempRoot: root, stateHome: root, processEvidencePath: join(root, "processes.json"), showWindow: false },
		manifest: { artifactDir: root, agent: { mode: "fake" }, failure: null, remainingPids: [] },
		manifestPath: join(root, "manifest.json"),
		environment: {},
		keepTemp: true,
		windowsInstallation: {},
	} as unknown as DesktopLabFixture;
	let cycle = 0;
	let stopped = false;
	let held = false;
	let selected = "";
	let owner: DesktopLabDriver;
	const seen = new Set<string>();
	const pending = new Set<string>();
	const working = new Set<string>();
	const stops: string[] = [];
	const commands: string[] = [];
	const workspace = join(root, "task-checkout");
	const terminalId = getRuntimeDetailTerminalTaskId("1");
	let shellCommand = "";
	const instance = (id: string) => `launch-${cycle}-${id}`;
	const base = () => 1000 + 10 * cycle;
	const pty = (id: string) => base() + 2 + Number(id);
	const processes = () =>
		[base() - 1, base(), base() + 1, base() + 1, pty("0"), pty("1")].map((parentPid, index) => ({
			pid: base() + index,
			parentPid,
			startedAt: `windows:${base() + index}`,
			command: "fixture",
		}));
	const publish = async (current: DesktopLabFixture) => {
		const appPid = base();
		const helperPid = appPid + 1;
		Object.assign(current.manifest, { mainPid: appPid, helperPid, processes: processes() });
		await writeFile(
			current.config.processEvidencePath,
			JSON.stringify({
				version: 1,
				appPid,
				helperPid,
				phase: stopped ? "stopped" : "ready",
				generation: `generation-${cycle}`,
				runtimeOrigin: null,
			}),
		);
	};
	vi.mocked(discoverRuntimeOwner).mockImplementation(
		async () =>
			({
				claim: {
					purpose: "runtime",
					canonicalStateHome: root,
					generation: `generation-${cycle}`,
					previousGeneration: cycle ? `generation-${cycle - 1}` : null,
					process: { pid: base() + 1 },
				},
				processState: stopped ? "dead" : "live",
				released: stopped && fault !== "unreleased",
			}) as Awaited<ReturnType<typeof discoverRuntimeOwner>>,
	);
	vi.mocked(listDesktopProcesses).mockImplementation(async () => {
		const rows = processes();
		if (cycle !== 1 || (stopped && fault !== "surviving-shell" && fault !== "reused-pid")) return rows;
		const reused = (shellCommand && fault === "replaced-shell") || (stopped && fault === "reused-pid");
		return [
			...rows,
			{ pid: 1016, parentPid: 1011, startedAt: reused ? "windows:1017" : "windows:1016", command: "cmd" },
		];
	});
	vi.mocked(readDesktopFakeHistory).mockImplementation(async ({ taskId, marker }) => {
		expect(marker).toBe(`relaunch-chat-${taskId}`);
		return { sha256: fault === "history" && cycle === 2 ? "changed" : `hash-${taskId}`, bytes: 80 };
	});
	vi.mocked(readDesktopTaskSession).mockImplementation(async (home, id, projectId) => {
		expect([home, projectId]).toEqual([root, "project"]);
		if (fault === "lost-task" && stopped && held && id === "1") return null;
		const sessionInstanceId = instance(id);
		const providerSessionId = `agent-lab-${id}`;
		const running = !stopped && working.has(id);
		const resuming =
			cycle === 1 &&
			!stopped &&
			!running &&
			(fault === "stabilizing" || fault === "replaced-pty" || fault === "pending-stale-work");
		const firstHook = resuming && !pending.has(id);
		if (firstHook) pending.add(id);
		return {
			taskId: id,
			taskCreatedAt: Number(id) + 1,
			sessionLaunchPath: workspace,
			sessionInstanceId,
			agentId: "codex",
			pid: stopped ? null : resuming && !firstHook && fault === "replaced-pty" ? 9999 : pty(id),
			resumeSessionId: providerSessionId,
			state: running ? "running" : "awaiting_review",
			reviewReason: running ? null : "interrupted",
			startupRecoveryRequired:
				stopped ||
				firstHook ||
				(held && fault !== "early-completion" && !(fault === "completion-before-quit" && seen.has(id))),
			recentProviderHookOrderObservations:
				held && fault !== "early-hook"
					? []
					: [
							{
								source: "codex",
								event: "activity",
								hookEventName: "SessionStart",
								deliveryId: `hook-${fault === "stale-hook" && cycle === 2 ? 1 : cycle}-${id}`,
								sessionInstanceId,
								providerSessionId,
							},
						],
			nativeWorkEvidence:
				running || (firstHook && fault === "pending-stale-work")
					? {
							provider: "codex",
							sessionInstanceId,
							providerSessionId,
							hookEventName: "UserPromptSubmit",
						}
					: null,
		} as RuntimeTaskSessionSummary;
	});
	vi.mocked(readFakeInvocationReceipt).mockImplementation(async ({ sessionInstanceId }) => {
		const id = sessionInstanceId.endsWith("-0") ? "0" : "1";
		expect(sessionInstanceId).toBe(instance(id));
		const providerSessionId = fault === "wrong-id" && cycle === 2 ? "wrong-id" : `agent-lab-${id}`;
		const receipt: fakeReceipts.FakeInvocationReceipt = {
			version: 1,
			taskId: id,
			provider: "codex",
			pid: pty(id) + 2,
			providerSessionId,
			sessionInstanceId,
			historyPresent: true,
			promptPresent: !cycle || (cycle === 1 && fault === "prompt-replay") || (held && fault === "held-replay"),
			resumeKind: cycle ? "targeted" : "fresh",
			requestedSessionId: cycle ? providerSessionId : null,
			...(held && fault !== "not-held" && { heldBeforeSessionStart: true as const }),
		};
		if (!seen.has(id)) await writeFakeInvocationReceipt({ stateHome: root, receipt });
		seen.add(id);
		return receipt;
	});
	const locator = {
		or: () => locator,
		first: () => locator,
		and: () => locator,
		getByRole: () => locator,
		locator: () => locator,
		isVisible: async () => false,
		waitFor: async () => {},
		click: async () => {},
		focus: async () => {},
	};
	const page = {
		url: () => `app://quarterdeck/project?task=${selected}`,
		waitForURL: async (match: (url: URL) => boolean) => expect(match(new URL(page.url()))).toBe(true),
		getByRole: (role: string) => (role === "link" ? { isVisible: async () => fault === "manual" } : locator),
		getByTestId: () => locator,
		getByText: () => locator,
		evaluate: async (_query: unknown, scope: { projectId: string; terminalId: string }) => {
			expect(scope).toEqual({ projectId: "project", terminalId });
			expect([cycle, selected, working.size]).toEqual([1, "1", 2]);
			return {
				taskId: terminalId,
				taskCreatedAt: fault === "wrong-generation" ? 3 : 2,
				sessionInstanceId: "shell-instance",
				sessionLaunchPath: fault === "wrong-workspace" ? join(root, "other-checkout") : workspace,
				agentId: null,
				state: "running",
				pid: 1016,
				startedAt: 1,
				updatedAt: 2,
				lastOutputAt: null,
				reviewReason: null,
				exitCode: null,
			};
		},
		locator: (selector: string) => ({
			...locator,
			press: async () => {
				expect(held).toBe(false);
				expect(seen).toEqual(new Set(["0", "1"]));
				if (cycle === 1 && fault === "stabilizing") expect(pending.size).toBe(2);
				selected = selector.includes('data-task-id="0"') ? "0" : "1";
			},
		}),
		keyboard: {
			type: async (command: string) => {
				expect(cycle).toBe(1);
				expect(command).toContain("%QUARTERDECK_AGENT_LAB_HOOK_NODE%");
				expect(command).toContain("process.ppid");
				expect(command).toContain("process.cwd()");
				shellCommand = command;
			},
			insertText: async (command: string) => {
				expect(held).toBe(false);
				if (command.startsWith("/new-turn ")) working.add(selected);
				commands.push(command);
			},
			press: async () => {},
		},
	};
	function makeDriver(current: DesktopLabFixture): DesktopLabDriver {
		const driver = {
			fixture: current,
			launch: async () => {
				expect(owner).toBe(driver);
				expect(stopped).toBe(true);
				expect(current.manifest.mainPid).toBeNull();
				expect(current.manifest.shutdown).toBeUndefined();
				if (fault === "launch") throw new Error("SDK rejected launch");
				cycle++;
				seen.clear();
				working.clear();
				stopped = false;
				held = current.environment.QUARTERDECK_AGENT_LAB_HOLD_CODEX_RESUME === "1";
				expect(held).toBe(cycle === 3);
				await publish(current);
				return page;
			},
			markReady: vi.fn(),
			inspect: vi.fn(),
			sockets: {
				assertTraffic: () => expect(held).toBe(false),
				terminalOutputFence: (project: string, task: string, pattern: RegExp) => {
					if (task === terminalId) {
						const cwd = fault === "wrong-workspace" ? join(root, "other-checkout") : workspace;
						const digest = createHash("sha256").update(cwd.toLowerCase()).digest("hex").slice(0, 16);
						return {
							receipt: () => {
								const nonce = /'([0-9a-f]{8})-'/u.exec(shellCommand)?.[1];
								expect(shellCommand).not.toMatch(pattern);
								expect(`${nonce}-1016-${digest}`).toMatch(pattern);
								return 64;
							},
							dispose: vi.fn(),
						};
					}
					expect([project, task]).toEqual(["project", selected]);
					expect(`AGENT LAB NEW TURN: relaunch-${cycle}-${selected}`).toMatch(pattern);
					return { receipt: () => 128, dispose: vi.fn() };
				},
			},
			stop: async (_failure: unknown, via?: "window_close") => {
				expect(seen.size).toBe(2);
				expect(working.size).toBe(held ? 0 : 2);
				stops.push(via ?? (held ? "in-flight-quit" : "quit"));
				stopped = true;
				const first = resolveFakeInvocationReceiptPath({ stateHome: root, sessionInstanceId: "launch-0-0" });
				if (cycle === 2 && fault === "missing-prior") await rm(first);
				if (cycle === 2 && fault === "changed-prior") {
					const receipt = JSON.parse(await readFile(first, "utf8"));
					await writeFile(first, JSON.stringify({ ...receipt, pid: 999 }));
				}
				if (cycle === 4 && fault === "extra-invocation") {
					const path = resolveFakeInvocationReceiptPath({ stateHome: root, sessionInstanceId: instance("0") });
					const receipt = JSON.parse(await readFile(path, "utf8"));
					await writeFakeInvocationReceipt({
						stateHome: root,
						receipt: { ...receipt, sessionInstanceId: "unexpected-retry", pid: 999 },
					});
				}
				current.manifest.status = "stopped";
				current.manifest.shutdown = {
					gracefulQuit: { attempted: true, outcome: "sdk_close_completed", via },
					fallbackUsed: fault === "fallback",
					remainingBeforeFallback: [],
				};
				await publish(current);
			},
		} as unknown as DesktopLabDriver;
		return driver;
	}
	vi.mocked(DesktopLabDriver).mockImplementation(makeDriver);
	owner = makeDriver(fixture);
	await publish(fixture);
	const transfer = vi.fn((next: DesktopLabDriver) => {
		owner = next;
	});
	const run = () =>
		exerciseWindowsTaskRelaunch(page as unknown as Page, owner, {
			createTask: async (label) => {
				selected = label.endsWith("0") ? "0" : "1";
				return selected;
			},
			assertRendererIsolation: vi.fn(),
			setCleanupOwner: transfer,
		});
	return { run, transfer, stops, commands };
}

describe("hidden Windows two-chat cold starts", () => {
	it("resumes before interaction, quits during two held resumes, then verifies both chats and final cleanup", async () => {
		const test = await scenario();
		await test.run();
		expect(test.transfer).toHaveBeenCalledTimes(4);
		expect(test.stops).toEqual(["window_close", "quit", "quit", "in-flight-quit", "quit"]);
		expect(test.commands.filter((command) => command.startsWith("/new-turn"))).toHaveLength(8);
		const quit = JSON.parse(await readFile(join(root, "windows-task-relaunch-1-shutdown.json"), "utf8"));
		expect(quit.handoff).toHaveLength(2);
		expect(quit.invocations).toEqual({ prior: 2, unseen: 2, total: 4 });
		const final = JSON.parse(await readFile(join(root, "windows-task-relaunch-4-shutdown.json"), "utf8"));
		expect(final.invocations).toEqual({ prior: 8, unseen: 2, total: 10 });
		expect(quit.workspaceShell).toMatchObject({
			taskId: "1",
			pid: 1016,
			parentPid: 1011,
			birth: "windows:1016",
			sessionInstanceId: "shell-instance",
			acknowledgedBytes: 64,
			exactProcessExited: true,
		});
		const proof = JSON.parse(await readFile(join(root, "windows-task-relaunch-3-resuming.json"), "utf8"));
		expect(proof.workspaceShell).toBeNull();
		expect(proof.tasks).toMatchObject(
			[0, 1].map((id) => ({
				launch: { taskId: String(id), hook: null },
				receipt: { requestedSessionId: `agent-lab-${id}`, heldBeforeSessionStart: true },
				work: null,
				acknowledgedBytes: null,
			})),
		);
	});
	it("rechecks both durable handoffs after SessionStart before opening either viewer", async () => {
		await (await scenario("stabilizing")).run();
		for (const id of ["0", "1"]) {
			const reads = vi
				.mocked(readFakeInvocationReceipt)
				.mock.calls.filter(([args]) => args.sessionInstanceId === `launch-1-${id}`);
			expect(reads).toHaveLength(2);
		}
	});
	it("does not confuse a recycled PID with the retired shell", async () => {
		await (await scenario("reused-pid")).run();
	});
	it.each([
		["replaced-pty", "changed launch identity during stabilization", 1],
		["pending-stale-work", "reused work evidence", 1],
		["wrong-workspace", "different task checkouts", 1],
		["wrong-generation", "selected task generation", 1],
		["replaced-shell", "exited or was replaced before Quit", 1],
		["surviving-shell", "exit of the exact workspace shell", 1],
		["fallback", "confirmed graceful Windows shutdown", 0],
		["unreleased", "stopped runtime owner", 0],
		["stale-hook", "reused work evidence", 2],
		["manual", "manual session recovery", 1],
		["launch", "SDK rejected launch", 1],
		["wrong-id", "current launch and its exact history", 2],
		["history", "changed the seeded history", 2],
		["early-hook", "in-flight targeted resume", 3],
		["early-completion", "in-flight targeted resume", 3],
		["completion-before-quit", "no longer awaiting automatic resume", 3],
		["prompt-replay", "Unexpected launch prompt presence", 1],
		["held-replay", "in-flight targeted resume", 3],
		["extra-invocation", "Expected 10 fake invocations after shutdown, found 11", 4],
		["changed-prior", "changed fake invocation receipt", 2],
		["missing-prior", "Expected 6 fake invocations after shutdown, found 5", 2],
		["not-held", "in-flight targeted resume", 3],
		["lost-task", "exact interrupted handoff", 3],
	] as const)("fails closed on %s and keeps the last cleanup owner", async (fault, message, transfers) => {
		const test = await scenario(fault);
		await expect(test.run()).rejects.toThrow(message);
		expect(test.transfer).toHaveBeenCalledTimes(transfers);
	});
});
