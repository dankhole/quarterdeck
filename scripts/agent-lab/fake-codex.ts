#!/usr/bin/env node

import { spawn } from "node:child_process";
import { appendFile, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

import { buildGitCommandArgs, resolveWindowsCompatibleCommand } from "../../src/core";
import { buildQuarterdeckRuntimeUrl } from "../../src/core/runtime-endpoint";

import {
	buildClaudeHookPayload,
	createFakeAgentTerminalInput,
	type FakeAgentCommand,
	getFakeAgentVersionOutput,
	hasFakeClaudeHookCommand,
	parseFakeAgentCommand,
	parseFakeAgentProvider,
	resolveFakeAgentInvocation,
	resolveFakeAgentScenario,
	shouldFakeAgentUseFullscreen,
} from "./fake-agent-protocol";
import { readFakeCodexHistory } from "./fake-codex-history";
import { renderFakeCodexInterruption } from "./fake-codex-interruption";
import {
	hasFakeCodexHistory,
	initializeFreshFakeCodexHistory,
	resolveFakeCodexHistoryPath,
	writeFakeInvocationReceipt,
} from "./fake-invocation-receipt";
import { appendFakePiMessage, type FakePiHistory, initializeFakePiHistory } from "./fake-pi-history";
import { AgentLabScenarioSchema } from "./types";

const args = process.argv.slice(2);
const provider = parseFakeAgentProvider(process.env.QUARTERDECK_AGENT_LAB_PROVIDER);
const invocation = resolveFakeAgentInvocation(provider, args);
const APPROVAL_COMPLETION_DELAY_MS = 5_000;
const taskId = process.env.QUARTERDECK_HOOK_TASK_ID ?? "unknown-task";
const requestedSessionId = invocation.requestedSessionId;
const sessionId = requestedSessionId || `agent-lab-${taskId}`;
let historyPath = "";
let piHistory: FakePiHistory | null = null;
let turn = 0;
let currentTurnId: string | null = null;
let nativeInterruptedTurn = false;
let promptSequence = 0;
let currentPromptId: string | null = null;
let lastSettledTurnId: string | null = null;
let toolUseSequence = 0;
let pendingToolUseId: string | null = null;
let closing = false;
let approvalOverlayActive = false;
let nativePermissionActive = false;
let pendingApprovalCompletion: NodeJS.Timeout | null = null;
let preserveRenderedPromptOnce = false;
const clipboardReadReports: boolean[] = [];

function clearPendingApprovalCompletion(): void {
	if (!pendingApprovalCompletion) return;
	clearTimeout(pendingApprovalCompletion);
	pendingApprovalCompletion = null;
}

function scheduleApprovedToolCompletion(message: string): void {
	clearPendingApprovalCompletion();
	pendingApprovalCompletion = setTimeout(() => {
		pendingApprovalCompletion = null;
		void executeCommand({ kind: "working", message });
	}, APPROVAL_COMPLETION_DELAY_MS);
	pendingApprovalCompletion.unref();
}

function writeLine(message = ""): void {
	process.stdout.write(`${message}\r\n`);
}

function ensureTurnId(): string {
	if (!currentTurnId) {
		turn += 1;
		currentTurnId = `agent-lab-turn-${turn}`;
	}
	return currentTurnId;
}

function ensurePromptId(): string {
	if (!currentPromptId) {
		promptSequence += 1;
		currentPromptId = `agent-lab-prompt-${promptSequence}`;
	}
	return currentPromptId;
}

function nextToolUseId(): string {
	toolUseSequence += 1;
	return `agent-lab-tool-${toolUseSequence}`;
}

async function emitHook(
	event: "activity" | "to_in_progress" | "to_review",
	options: {
		hookEventName: string;
		activityText?: string;
		finalMessage?: string;
		notificationType?: string;
		toolName?: string;
		toolUseId?: string;
		includeTurnId?: boolean;
		turnId?: string;
		promptId?: string;
		providerAgentId?: string;
		elicitationId?: string;
		message?: string;
		error?: string;
		backgroundWork?: boolean;
		sessionSource?: "startup" | "resume";
	} = { hookEventName: "AgentLab" },
): Promise<void> {
	const hookNode = process.env.QUARTERDECK_AGENT_LAB_HOOK_NODE;
	const tsxCliPath = process.env.QUARTERDECK_AGENT_LAB_TSX_CLI;
	const hookEntrypoint = process.env.QUARTERDECK_AGENT_LAB_CLI_ENTRYPOINT;
	const hookPrefix = hookNode ? [] : tsxCliPath ? [tsxCliPath] : null;
	if (!hookPrefix || !hookEntrypoint) {
		writeLine("[agent-lab] Hook environment is incomplete.");
		return;
	}
	const reliableActivity =
		options.hookEventName === "SessionStart" ||
		options.hookEventName === "PermissionDenied" ||
		options.hookEventName === "SubagentStop";
	const delivery = event === "activity" && !reliableActivity ? "notify" : "ingest";
	const hookArgs = [...hookPrefix, hookEntrypoint, "hooks", delivery, "--event", event, "--source", provider];
	const claudePayload =
		provider === "claude"
			? buildClaudeHookPayload(options.hookEventName, {
					sessionId,
					cwd: process.cwd(),
					promptId:
						options.includeTurnId === false || options.hookEventName === "SessionStart"
							? null
							: (options.promptId ?? ensurePromptId()),
					toolName: options.toolName,
					toolUseId: options.hookEventName === "PermissionRequest" ? undefined : options.toolUseId,
					elicitationId: options.elicitationId,
					providerAgentId: options.providerAgentId,
					notificationType: options.hookEventName === "PermissionRequest" ? undefined : options.notificationType,
					message: options.message ?? options.activityText,
					finalMessage: options.finalMessage,
					error: options.error,
					backgroundWork: options.backgroundWork,
					sessionSource: options.sessionSource,
				})
			: null;
	const claudeHttpHook =
		claudePayload && delivery === "notify" ? claudeHttpHooks.get(options.hookEventName) : undefined;
	if (claudeHttpHook) {
		await postClaudeHttpHook(claudeHttpHook, claudePayload);
		return;
	}
	if (provider === "codex" || provider === "pi") hookArgs.push("--transcript-path", historyPath);
	if (!claudePayload) {
		hookArgs.push("--hook-event-name", options.hookEventName, "--session-id", sessionId);
		if (options.includeTurnId !== false) {
			hookArgs.push("--turn-id", options.turnId ?? ensureTurnId());
		}
		if (options.activityText) hookArgs.push("--activity-text", options.activityText);
		if (options.finalMessage) hookArgs.push("--final-message", options.finalMessage);
		if (options.notificationType) hookArgs.push("--notification-type", options.notificationType);
		if (options.toolName) hookArgs.push("--tool-name", options.toolName);
		if (options.toolUseId) hookArgs.push("--tool-use-id", options.toolUseId);
	}

	await new Promise<void>((resolveHook) => {
		const hook = spawn(hookNode ?? process.execPath, hookArgs, {
			cwd: process.cwd(),
			env: process.env,
			stdio: [claudePayload ? "pipe" : "ignore", "ignore", "pipe"],
			windowsHide: true,
		});
		if (claudePayload) {
			hook.stdin?.end(`${JSON.stringify(claudePayload)}\n`);
		}
		let stderr = "";
		hook.stderr?.setEncoding("utf8");
		hook.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});
		hook.once("error", (error) => {
			writeLine(`[agent-lab hook error] ${error.message}`);
			resolveHook();
		});
		hook.once("exit", (code) => {
			if (code !== 0) {
				writeLine(`[agent-lab hook error] ${stderr.trim() || `exit ${code}`}`);
			}
			resolveHook();
		});
	});
}

function resolveFixturePath(relativePath: string): string {
	if (!relativePath || isAbsolute(relativePath)) {
		throw new Error("File path must be relative to the disposable project.");
	}
	const checkoutPath = resolve(process.cwd());
	const destination = resolve(checkoutPath, relativePath);
	const relativeToCheckout = relative(checkoutPath, destination);
	if (relativeToCheckout === ".." || relativeToCheckout.startsWith(`..${sep}`) || isAbsolute(relativeToCheckout)) {
		throw new Error("File path escaped the disposable project.");
	}
	return destination;
}

async function runGit(args: string[]): Promise<{ output: string; code: number }> {
	return new Promise((resolveGit) => {
		const command = resolveWindowsCompatibleCommand("git", buildGitCommandArgs(args));
		const child = spawn(command.binary, command.args, {
			cwd: process.cwd(),
			env: process.env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let output = "";
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			output += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			output += chunk;
		});
		child.once("error", (error) => resolveGit({ output: error.message, code: 1 }));
		child.once("exit", (code) => resolveGit({ output, code: code ?? 1 }));
	});
}

function printHelp(): void {
	writeLine("Agent-lab commands:");
	writeLine("  /needs-input [message]       request approval; y accepts, esc dismisses");
	writeLine("  /needs-input-auto [message]  request then provider-approve without local input");
	writeLine("  /approval-overlay            render hookless approval; y accepts, esc dismisses");
	writeLine("  /turn-interrupted            render Codex turn interruption without a native hook");
	writeLine("  /native-interrupt            emit Codex Interrupt without rendered failure text");
	writeLine("  /new-turn [message]          emit a new-turn UserPromptSubmit hook");
	writeLine("  /redraw-interruption-history redraw old interruption above current work");
	writeLine("  /local-action [message]      accept a TUI-local action without a hook");
	writeLine("  /compact                     run activity-only manual compaction hooks");
	writeLine("  /notification [message]      emit a Claude attention notification");
	writeLine("  /elicitation [message]       emit a Claude MCP elicitation wait");
	writeLine("  /elicitation-result [message] resolve the current Claude elicitation");
	writeLine("  /background-stop [message]   emit a pending root Stop and SubagentStop");
	writeLine("  /stop-failure [message]      emit a Claude StopFailure review");
	writeLine("  /queued-follow-up [message]  emit agent_end followed by a queued agent_start");
	writeLine("  /stale-run                   replay the last completed Pi run identity");
	writeLine("  /fail-next-resume            crash now and fail the next targeted Pi resume");
	writeLine("  /progress [message]          append a synthetic Codex/Pi assistant progress message");
	writeLine("  /working [message]           transition back to running");
	writeLine("  /review [message]            finish the turn for review");
	writeLine("  /write <path> <contents>     write inside the disposable checkout");
	writeLine("  /commit [message]            commit all disposable changes");
	writeLine("  /status                      show git status");
	writeLine("  /clipboard-read              read the lab clipboard through OSC 52");
	writeLine("  /hyperlink                   print a labeled OSC 8 link to the lab runtime");
	writeLine("  /spam [1-2000]               produce terminal scrollback");
	writeLine("  /alt-on | /alt-off           exercise the alternate screen");
	writeLine("  /delay-review <ms> [message] schedule a review hook");
	writeLine("  /fail [message]              exit non-zero");
	writeLine("  /exit [code]                 exit with a chosen code");
}

async function executeCommand(command: FakeAgentCommand): Promise<void> {
	switch (command.kind) {
		case "help":
			printHelp();
			return;
		case "needs-input":
			clearPendingApprovalCompletion();
			approvalOverlayActive = false;
			nativePermissionActive = true;
			pendingToolUseId = nextToolUseId();
			writeLine(`AGENT LAB NEEDS INPUT: ${command.message}`);
			await emitHook(provider === "claude" ? "to_in_progress" : "activity", {
				hookEventName: "PreToolUse",
				activityText: command.message,
				toolName: "AgentLab",
				toolUseId: pendingToolUseId,
			});
			await emitHook("to_review", {
				hookEventName: "PermissionRequest",
				activityText: "Waiting for approval",
				notificationType: "permission_prompt",
				toolName: "AgentLab",
				toolUseId: pendingToolUseId,
			});
			return;
		case "needs-input-auto":
			clearPendingApprovalCompletion();
			approvalOverlayActive = false;
			nativePermissionActive = false;
			pendingToolUseId = nextToolUseId();
			writeLine(`AGENT LAB AUTO APPROVAL REQUEST: ${command.message}`);
			await emitHook(provider === "claude" ? "to_in_progress" : "activity", {
				hookEventName: "PreToolUse",
				activityText: command.message,
				toolName: "AgentLab",
				toolUseId: pendingToolUseId,
			});
			await emitHook("to_review", {
				hookEventName: "PermissionRequest",
				activityText: "Waiting for provider approval",
				notificationType: "permission_prompt",
				toolName: "AgentLab",
			});
			scheduleApprovedToolCompletion("Provider-approved tool completed");
			return;
		case "approval-overlay":
			clearPendingApprovalCompletion();
			nativePermissionActive = false;
			approvalOverlayActive = true;
			pendingToolUseId = nextToolUseId();
			{
				const rows = Math.max(10, process.stdout.rows ?? 40);
				const startRow = rows - 8;
				process.stdout.write("\u001b[2J\u001b[H");
				process.stdout.write(`\u001b[${startRow};1H  Would you like to run the following command?`);
				process.stdout.write(`\u001b[${startRow + 2};1H  $ echo agent-lab-approval`);
				process.stdout.write(`\u001b[${startRow + 4};1H› 1. Yes, proceed (y)`);
				process.stdout.write(`\u001b[${startRow + 5};1H  2. No, and tell Codex what to do differently (esc)`);
				process.stdout.write(`\u001b[${rows};1H  Press enter to confirm or esc to cancel`);
			}
			return;
		case "native-interrupt":
			if (provider !== "codex") {
				throw new Error("/native-interrupt requires the fake Codex provider.");
			}
			clearPendingApprovalCompletion();
			nativePermissionActive = false;
			approvalOverlayActive = false;
			pendingToolUseId = null;
			nativeInterruptedTurn = true;
			process.stdout.write("\u001b[2J\u001b[H");
			writeLine("AGENT LAB NATIVE INTERRUPT");
			await emitHook("to_review", { hookEventName: "Interrupt" });
			// Keep the interrupted turn identity so /working and /review can
			// exercise delayed same-turn events. /new-turn admits fresh work.
			return;
		case "turn-interrupted":
			preserveRenderedPromptOnce = true;
			process.stdout.write(renderFakeCodexInterruption(process.stdout.columns ?? 80, "current"));
			return;
		case "new-turn":
			nativeInterruptedTurn = false;
			currentTurnId = null;
			currentPromptId = null;
			writeLine(`AGENT LAB NEW TURN: ${command.message}`);
			await emitHook("to_in_progress", {
				hookEventName: "UserPromptSubmit",
				activityText: command.message,
			});
			return;
		case "redraw-interruption-history":
			preserveRenderedPromptOnce = true;
			clipboardReadReports.push(false);
			// Receipt follows this exact frame. A later Readline command can erase
			// its final composer and is not a neutral historical-redraw fence.
			process.stdout.write(renderFakeCodexInterruption(process.stdout.columns ?? 80, "historical"));
			return;
		case "local-action":
			writeLine(`AGENT LAB LOCAL ACTION: ${command.message}`);
			return;
		case "compact":
			writeLine("AGENT LAB COMPACTION STARTED");
			await emitHook("activity", {
				hookEventName: "PreCompact",
				activityText: "Compacting local conversation context",
			});
			await emitHook("activity", {
				hookEventName: "PostCompact",
				activityText: "Local conversation context compacted",
			});
			writeLine("AGENT LAB COMPACTION COMPLETE");
			return;
		case "notification":
			if (provider !== "claude") {
				writeLine("AGENT LAB UNSUPPORTED: /notification requires fake Claude");
				return;
			}
			writeLine(`AGENT LAB CLAUDE NOTIFICATION: ${command.message}`);
			await emitHook("activity", {
				hookEventName: "Notification",
				notificationType: "agent_needs_input",
				message: command.message,
			});
			return;
		case "elicitation":
			if (provider !== "claude") {
				writeLine("AGENT LAB UNSUPPORTED: /elicitation requires fake Claude");
				return;
			}
			writeLine(`AGENT LAB CLAUDE ELICITATION: ${command.message}`);
			await emitHook("to_review", {
				hookEventName: "Elicitation",
				activityText: command.message,
				elicitationId: "agent-lab-elicitation-1",
			});
			return;
		case "elicitation-result":
			if (provider !== "claude") {
				writeLine("AGENT LAB UNSUPPORTED: /elicitation-result requires fake Claude");
				return;
			}
			writeLine(`AGENT LAB CLAUDE ELICITATION RESULT: ${command.message}`);
			await emitHook("to_in_progress", {
				hookEventName: "ElicitationResult",
				activityText: command.message,
				elicitationId: "agent-lab-elicitation-1",
			});
			return;
		case "background-stop":
			if (provider !== "claude") {
				writeLine("AGENT LAB UNSUPPORTED: /background-stop requires fake Claude");
				return;
			}
			writeLine(`AGENT LAB CLAUDE BACKGROUND STOP: ${command.message}`);
			await emitHook("to_review", {
				hookEventName: "Stop",
				activityText: command.message,
				finalMessage: command.message,
				backgroundWork: true,
			});
			await emitHook("activity", {
				hookEventName: "SubagentStop",
				activityText: "Synthetic background agent completed",
				finalMessage: "Synthetic background agent completed",
				providerAgentId: "agent-lab-background-1",
			});
			return;
		case "stop-failure":
			if (provider !== "claude") {
				writeLine("AGENT LAB UNSUPPORTED: /stop-failure requires fake Claude");
				return;
			}
			writeLine(`AGENT LAB CLAUDE STOP FAILURE: ${command.message}`);
			await emitHook("to_review", {
				hookEventName: "StopFailure",
				finalMessage: command.message,
				error: "agent_lab_simulated_failure",
			});
			currentPromptId = null;
			return;
		case "queued-follow-up": {
			const endedTurnId = ensureTurnId();
			writeLine("AGENT LAB PI QUEUED FOLLOW-UP: agent_end emitted");
			await emitHook("activity", {
				hookEventName: "AgentEnd",
				activityText: "Pi agent loop ended with queued input pending",
				turnId: endedTurnId,
			});
			currentTurnId = null;
			writeLine(`AGENT LAB PI QUEUED FOLLOW-UP STARTED: ${command.message}`);
			await emitHook("to_in_progress", {
				hookEventName: "AgentStart",
				activityText: command.message,
			});
			return;
		}
		case "stale-run":
			if (!lastSettledTurnId) {
				writeLine("AGENT LAB PI STALE RUN SKIPPED: no settled run");
				return;
			}
			writeLine(`AGENT LAB PI STALE RUN REPLAYED: ${lastSettledTurnId}`);
			await emitHook("to_in_progress", {
				hookEventName: "AgentStart",
				activityText: "Stale completed Pi run replay",
				turnId: lastSettledTurnId,
			});
			return;
		case "fail-next-resume":
			await writeResumeFailureMarker();
			writeLine("AGENT LAB PI NEXT TARGETED RESUME WILL FAIL");
			closing = true;
			setTimeout(() => process.exit(1), 20).unref();
			return;
		case "review":
			clearPendingApprovalCompletion();
			nativePermissionActive = false;
			writeLine(`AGENT LAB REVIEW READY: ${command.message}`);
			if (provider === "pi") {
				const settledTurnId = ensureTurnId();
				if (piHistory) await appendFakePiMessage(piHistory, "assistant", command.message);
				await emitHook("activity", {
					hookEventName: "AgentEnd",
					activityText: "Pi agent loop ended; waiting for settlement",
					turnId: settledTurnId,
				});
				await emitHook("to_review", {
					hookEventName: "AgentSettled",
					activityText: command.message,
					finalMessage: command.message,
					turnId: settledTurnId,
				});
				lastSettledTurnId = settledTurnId;
			} else {
				await emitHook("to_review", {
					hookEventName: "Stop",
					activityText: command.message,
					finalMessage: command.message,
				});
			}
			if (!nativeInterruptedTurn) {
				currentTurnId = null;
				currentPromptId = null;
			}
			pendingToolUseId = null;
			return;
		case "progress": {
			if (provider !== "codex" && provider !== "pi") return;
			if (piHistory) {
				await appendFakePiMessage(piHistory, "assistant", command.message);
			} else {
				await appendFile(
					historyPath,
					`${JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: command.message }] } })}\n`,
				);
			}
			writeLine(`AGENT LAB PROGRESS: ${command.message}`);
			await emitHook("activity", { hookEventName: "PostToolUse", activityText: "Progress available" });
			return;
		}
		case "working":
			clearPendingApprovalCompletion();
			nativePermissionActive = false;
			writeLine(`AGENT LAB WORKING: ${command.message}`);
			await emitHook("to_in_progress", {
				hookEventName: provider === "pi" ? (pendingToolUseId ? "PermissionResolved" : "AgentStart") : "PostToolUse",
				activityText: command.message,
				toolName: "AgentLab",
				toolUseId: pendingToolUseId ?? nextToolUseId(),
			});
			pendingToolUseId = null;
			return;
		case "write": {
			const destination = resolveFixturePath(command.relativePath);
			await emitHook("to_in_progress", {
				hookEventName: "PostToolUse",
				activityText: `Writing ${command.relativePath}`,
				toolName: "Write",
				toolUseId: nextToolUseId(),
			});
			await mkdir(dirname(destination), { recursive: true });
			await writeFile(destination, `${command.contents}\n`, "utf8");
			writeLine(`AGENT LAB WROTE: ${command.relativePath}`);
			return;
		}
		case "commit": {
			await emitHook("to_in_progress", {
				hookEventName: "PostToolUse",
				activityText: "Committing fixture changes",
				toolName: "Bash",
				toolUseId: nextToolUseId(),
			});
			const add = await runGit(["add", "--all"]);
			if (add.code !== 0) {
				writeLine(`AGENT LAB GIT ERROR: ${add.output.trim()}`);
				return;
			}
			const commit = await runGit(["commit", "-m", command.message]);
			writeLine(
				commit.code === 0 ? `AGENT LAB COMMITTED: ${command.message}` : `AGENT LAB GIT: ${commit.output.trim()}`,
			);
			return;
		}
		case "status": {
			const status = await runGit(["status", "--short", "--branch"]);
			writeLine("AGENT LAB GIT STATUS:");
			for (const line of status.output.trimEnd().split("\n")) {
				writeLine(line);
			}
			return;
		}
		case "hyperlink": {
			const url = buildQuarterdeckRuntimeUrl("/health");
			// Exercise the same browser/provider mouse arbitration as a fullscreen TUI.
			process.stdout.write("\u001b[?1000h\u001b[?1006h");
			writeLine(`AGENT LAB LINK: \u001b]8;;${url}\u001b\\Open lab health\u001b]8;;\u001b\\`);
			return;
		}
		case "clipboard-read":
			clipboardReadReports.push(true);
			process.stdout.write("\u001b]52;c;?\u0007");
			writeLine("AGENT LAB CLIPBOARD READ REQUESTED");
			return;
		case "spam":
			for (let index = 1; index <= command.count; index += 1) {
				writeLine(`AGENT LAB OUTPUT ${String(index).padStart(4, "0")}/${String(command.count).padStart(4, "0")}`);
			}
			return;
		case "alternate-screen":
			process.stdout.write(command.enabled ? "\u001b[?1049h\u001b[2J\u001b[H" : "\u001b[?1049l");
			writeLine(command.enabled ? "AGENT LAB ALTERNATE SCREEN" : "AGENT LAB NORMAL SCREEN");
			return;
		case "delay-review":
			writeLine(`AGENT LAB REVIEW SCHEDULED: ${command.delayMs}ms`);
			setTimeout(() => {
				void executeCommand({ kind: "review", message: command.message });
			}, command.delayMs).unref();
			return;
		case "fail":
			writeLine(`AGENT LAB FAILURE: ${command.message}`);
			closing = true;
			setTimeout(() => process.exit(1), 20).unref();
			return;
		case "exit":
			writeLine(`AGENT LAB EXIT: ${command.code}`);
			closing = true;
			setTimeout(() => process.exit(command.code), 20).unref();
			return;
		case "echo":
			writeLine(`AGENT LAB ECHO: ${command.text}`);
	}
}

async function runScenario(scenario: ReturnType<typeof AgentLabScenarioSchema.parse>): Promise<void> {
	switch (scenario) {
		case "idle":
			return;
		case "needs-input":
			await executeCommand({ kind: "needs-input", message: "Scenario requested approval" });
			return;
		case "review":
			await executeCommand({ kind: "review", message: "Scenario completed for review" });
			return;
		case "failure":
			await executeCommand({ kind: "fail", message: "Scenario simulated an agent failure" });
			return;
		case "git-dirty":
			await executeCommand({
				kind: "write",
				relativePath: "agent-lab-output.txt",
				contents: "dirty fixture change",
			});
			return;
		case "terminal-stress":
			await executeCommand({ kind: "spam", count: 400 });
			return;
		case "claude-lifecycle":
			await executeCommand({ kind: "new-turn", message: "Synthetic Claude prompt submitted" });
			await executeCommand({ kind: "needs-input", message: "Synthetic Claude permission request" });
			await executeCommand({ kind: "notification", message: "Synthetic Claude notification" });
			await executeCommand({ kind: "working", message: "Synthetic Claude tool completed" });
			await executeCommand({ kind: "elicitation", message: "Choose a synthetic option" });
			await executeCommand({ kind: "elicitation-result", message: "Synthetic option selected" });
			await executeCommand({ kind: "background-stop", message: "Waiting for synthetic background work" });
			await executeCommand({ kind: "review", message: "Synthetic Claude lifecycle completed" });
			return;
		case "claude-failure":
			await executeCommand({ kind: "new-turn", message: "Synthetic Claude failing prompt submitted" });
			await executeCommand({ kind: "stop-failure", message: "Synthetic Claude turn failed" });
	}
}

function handleProbe(): boolean {
	if (args.includes("--version") || args[0] === "version") {
		process.stdout.write(`${getFakeAgentVersionOutput(provider)}\n`);
		return true;
	}
	if (args[0] === "features" && args[1] === "list") {
		process.stdout.write("hooks                                stable             true\n");
		return true;
	}
	return false;
}

function getResumeFailureMarkerPath(): string {
	const stateHome = process.env.QUARTERDECK_STATE_HOME;
	if (!stateHome) {
		throw new Error("QUARTERDECK_STATE_HOME is required for deterministic Pi resume failure.");
	}
	return join(stateHome, "agent-lab", "pi-resume-failures", taskId);
}

async function writeResumeFailureMarker(): Promise<void> {
	const markerPath = getResumeFailureMarkerPath();
	await mkdir(dirname(markerPath), { recursive: true });
	await writeFile(markerPath, "fail-once\n", "utf8");
}

async function consumeResumeFailureMarker(): Promise<boolean> {
	if (provider !== "pi" || !requestedSessionId) {
		return false;
	}
	try {
		await unlink(getResumeFailureMarkerPath());
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return false;
		}
		throw error;
	}
}

async function assertClaudeLaunchContract(): Promise<void> {
	if (provider !== "claude") return;
	if (args.includes("--continue") && requestedSessionId) {
		throw new Error("Fake Claude received conflicting --continue and --resume options.");
	}
	if (!invocation.settingsPath) {
		throw new Error("Fake Claude requires Quarterdeck's launch-scoped --settings file.");
	}
	const parsed = JSON.parse(await readFile(invocation.settingsPath, "utf8")) as {
		hooks?: Record<string, unknown>;
	};
	const expectedHookCommands = {
		SessionStart: ["ingest", "activity"],
		UserPromptSubmit: ["ingest", "to_in_progress"],
		PreToolUse: ["ingest", "to_in_progress"],
		PermissionRequest: ["ingest", "to_review"],
		Notification: ["notify", "activity"],
		PostToolUse: ["ingest", "to_in_progress"],
		SubagentStop: ["ingest", "activity"],
		Elicitation: ["ingest", "to_review"],
		ElicitationResult: ["ingest", "to_in_progress"],
		Stop: ["ingest", "to_review"],
		StopFailure: ["ingest", "to_review"],
	} as const;
	for (const [hookName, groups] of Object.entries(parsed.hooks ?? {})) {
		const httpHook = readClaudeHttpHook(groups);
		if (httpHook) claudeHttpHooks.set(hookName, httpHook);
	}
	for (const [hookName, [delivery, event]] of Object.entries(expectedHookCommands)) {
		const httpHook = claudeHttpHooks.get(hookName);
		if (httpHook) {
			// Best-effort hooks may use Claude's HTTP transport instead of `hooks notify`.
			const url = new URL(httpHook.url);
			if (
				delivery !== "notify" ||
				url.pathname !== "/api/hooks/notify" ||
				url.searchParams.get("event") !== event ||
				url.searchParams.get("source") !== "claude"
			) {
				throw new Error(`Fake Claude settings do not map ${hookName} to ${delivery}:${event}.`);
			}
			continue;
		}
		if (!hasFakeClaudeHookCommand(parsed.hooks?.[hookName], delivery, event)) {
			throw new Error(`Fake Claude settings do not map ${hookName} to ${delivery}:${event}.`);
		}
	}
}

interface FakeClaudeHttpHook {
	url: string;
	headers: Record<string, string>;
	allowedEnvVars: string[];
}

const claudeHttpHooks = new Map<string, FakeClaudeHttpHook>();

function readClaudeHttpHook(groups: unknown): FakeClaudeHttpHook | null {
	const group: unknown = Array.isArray(groups) ? groups[0] : null;
	const handlers: unknown = group && typeof group === "object" ? (group as { hooks?: unknown }).hooks : null;
	const handler: unknown = Array.isArray(handlers) ? handlers[0] : null;
	if (!handler || typeof handler !== "object") return null;
	const { type, url, headers, allowedEnvVars } = handler as Record<string, unknown>;
	if (type !== "http" || typeof url !== "string" || !headers || typeof headers !== "object") return null;
	const allowed = Array.isArray(allowedEnvVars)
		? allowedEnvVars.filter((name): name is string => typeof name === "string")
		: [];
	return {
		url,
		headers: Object.fromEntries(
			Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
		),
		allowedEnvVars: allowed,
	};
}

/** Delivers a hook the way Claude does for `type: "http"`: interpolate allowlisted env into headers, then POST. */
async function postClaudeHttpHook(hook: FakeClaudeHttpHook, payload: unknown): Promise<void> {
	const headers = Object.fromEntries(
		Object.entries(hook.headers).map(([name, template]) => [
			name,
			template.replace(
				/\$\{([A-Z0-9_]+)\}|\$([A-Z0-9_]+)/g,
				(_, braced: string | undefined, bare: string | undefined) => {
					const envName = braced ?? bare ?? "";
					return hook.allowedEnvVars.includes(envName) ? (process.env[envName] ?? "") : "";
				},
			),
		]),
	);
	try {
		const response = await fetch(hook.url, {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(5_000),
		});
		await response.arrayBuffer();
		if (!response.ok) writeLine(`[agent-lab hook error] HTTP ${response.status}`);
	} catch (error) {
		writeLine(`[agent-lab hook error] ${error instanceof Error ? error.message : String(error)}`);
	}
}

function assertCodexLaunchContract(): void {
	if (provider !== "codex") return;
	const separator = args.indexOf("--");
	const optionArgs = separator === -1 ? args : args.slice(0, separator);
	const interruptConfig = optionArgs.find(
		(argument, index) => optionArgs[index - 1] === "-c" && argument.startsWith("hooks.Interrupt="),
	);
	// Commands are PowerShell-encoded on Windows. Assert installation without
	// assuming the platform-specific shell representation of their arguments.
	if (!interruptConfig || !/command\s*=\s*"[^"]+/.test(interruptConfig)) {
		throw new Error("Fake Codex requires a launch-scoped Interrupt command hook.");
	}
}

function serveModelCatalog(): void {
	const input = createInterface({ input: process.stdin, terminal: false });
	input.on("line", (line) => {
		const request = JSON.parse(line) as { id?: string | number; method: string; params?: unknown };
		if (request.id === undefined) return;
		if (request.method === "thread/read" || request.method === "thread/turns/list") {
			void readFakeCodexHistory(request.method, request.params).then(
				(result) => process.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`),
				() =>
					process.stdout.write(
						`${JSON.stringify({ id: request.id, error: { code: -32602, message: "Synthetic history unavailable" } })}\n`,
					),
			);
			return;
		}
		if (request.method === "initialize") {
			process.stdout.write(
				`${JSON.stringify({
					id: request.id,
					result: {
						userAgent: "agent-lab",
						codexHome: process.env.CODEX_HOME || process.cwd(),
						platformFamily: "unix",
						platformOs: process.platform,
					},
				})}\n`,
			);
			return;
		}
		if (request.method === "model/list") {
			const data = [
				{
					id: "lab-codex",
					model: "lab-codex",
					displayName: "Lab Codex",
					defaultReasoningEffort: "medium",
					isDefault: true,
					levels: ["low", "medium", "high"],
				},
				{
					id: "lab-fast",
					model: "lab-fast",
					displayName: "Lab Fast",
					defaultReasoningEffort: "low",
					isDefault: false,
					levels: ["low", "high"],
				},
			].map(({ levels, ...model }) => ({
				...model,
				hidden: false,
				supportedReasoningEfforts: levels.map((reasoningEffort) => ({
					reasoningEffort,
					description: `Synthetic ${reasoningEffort} effort`,
				})),
			}));
			process.stdout.write(`${JSON.stringify({ id: request.id, result: { data, nextCursor: null } })}\n`);
			return;
		}
		process.stdout.write(
			`${JSON.stringify({ id: request.id, error: { code: -32601, message: "Unsupported synthetic metadata method" } })}\n`,
		);
	});
}

async function recordInvocation(historyPresent: boolean, heldBeforeSessionStart = false): Promise<void> {
	const sessionInstanceId = process.env.QUARTERDECK_HOOK_SESSION_INSTANCE_ID;
	if (provider === "claude" || !process.env.QUARTERDECK_HOOK_TASK_ID || !sessionInstanceId) return;
	const stateHome = process.env.QUARTERDECK_STATE_HOME;
	if (!stateHome) throw new Error("Fake invocation receipt requires isolated state.");
	await writeFakeInvocationReceipt({
		stateHome,
		receipt: {
			version: 1,
			provider,
			taskId,
			sessionInstanceId,
			pid: process.pid,
			providerSessionId: sessionId,
			resumeKind: invocation.resumeKind,
			requestedSessionId,
			promptPresent: invocation.prompt.length > 0,
			historyPresent,
			...(heldBeforeSessionStart && { heldBeforeSessionStart: true as const }),
		},
	});
}

async function main(): Promise<void> {
	if (provider === "codex" && args[0] === "app-server") {
		serveModelCatalog();
		return;
	}
	if (handleProbe()) {
		return;
	}
	await assertClaudeLaunchContract();
	assertCodexLaunchContract();
	if (provider === "codex") {
		historyPath = await resolveFakeCodexHistoryPath(process.env, sessionId);
		if (invocation.resumeKind === "fresh") {
			await initializeFreshFakeCodexHistory(
				historyPath,
				sessionId,
				getFakeAgentVersionOutput("codex").replace("codex-cli ", ""),
			);
		}
		const historyPresent = await hasFakeCodexHistory(historyPath, sessionId);
		const hold =
			historyPresent &&
			invocation.resumeKind === "targeted" &&
			process.env.QUARTERDECK_AGENT_LAB_HOLD_CODEX_RESUME === "1";
		await recordInvocation(historyPresent, hold);
		if (invocation.resumeKind === "targeted" && !historyPresent) {
			throw new Error("Fake Codex targeted resume requires matching fixture-local history.");
		}
		if (hold) {
			// One hidden relaunch quits while both automatic resumes are waiting for their first hook.
			// Never release readiness on a timer: a missing Quit must fail rather than silently proceed.
			await delay(60_000);
			throw new Error("Fake Codex was not stopped during the held resume.");
		}
	}
	if (await consumeResumeFailureMarker()) {
		writeLine(`AGENT LAB PI TARGETED RESUME FAILED: ${requestedSessionId}`);
		process.exitCode = 78;
		return;
	}
	const prompt = invocation.prompt;
	if (provider === "pi") {
		piHistory = await initializeFakePiHistory({
			environment: process.env,
			sessionId,
			cwd: process.cwd(),
			prompt,
			resume: invocation.resumeKind === "targeted",
		});
		historyPath = piHistory.path;
		await recordInvocation(true);
	}
	const fallbackScenario = AgentLabScenarioSchema.parse(process.env.QUARTERDECK_AGENT_LAB_SCENARIO ?? "idle");
	const scenario = resolveFakeAgentScenario(prompt, fallbackScenario);
	const providerLabel = provider === "pi" ? "Pi" : provider === "claude" ? "Claude" : "Codex";
	if (shouldFakeAgentUseFullscreen(provider, args, process.env)) {
		process.stdout.write("\u001b[?1049h\u001b[2J\u001b[H");
	}
	writeLine(`Quarterdeck Agent Lab — deterministic fake ${providerLabel}`);
	writeLine(`AGENT LAB READY task=${taskId} scenario=${scenario}`);
	writeLine("Type /help for deterministic test commands.");
	void emitHook("activity", {
		hookEventName: provider === "pi" ? "session_meta" : "SessionStart",
		activityText: "Agent-lab session started",
		includeTurnId: provider !== "pi",
		sessionSource: invocation.resumeKind === "fresh" ? "startup" : "resume",
	});

	const terminalInput = createFakeAgentTerminalInput(process.stdin, {
		// Every query queues its response policy before writing OSC 52, so
		// unrelated keyboard input never enters reply-prefix buffering.
		hasPendingClipboardRead: () => clipboardReadReports.length > 0,
		onClipboardRead: (encodedText) => {
			// An inline historical-frame receipt is protocol-only: printing a marker
			// on its composer would invalidate the very screen the scenario tests.
			const report = clipboardReadReports.shift();
			if (!report || encodedText === null) return;
			const clipboardText = Array.from(Buffer.from(encodedText, "base64").toString("utf8"))
				.map((character) => {
					const code = character.charCodeAt(0);
					return code < 32 || code === 127 ? " " : character;
				})
				.join("")
				.slice(0, 200);
			writeLine(`AGENT LAB CLIPBOARD READ: ${clipboardText}`);
		},
	});
	const terminal = createInterface({
		input: terminalInput,
		output: process.stdout,
		terminal: true,
		// The fake consumes bare Escape as an immediate approval cancellation.
		// Keep Readline from retaining it as a long-lived ANSI prefix that can
		// swallow the leading slash of the next deterministic command.
		escapeCodeTimeout: 25,
	});
	terminalInput.on("data", (chunk: Buffer | string) => {
		const input = String(chunk);
		if (nativePermissionActive && input.toLowerCase() === "y") {
			nativePermissionActive = false;
			// The real Codex approval pane consumes this hotkey immediately rather
			// than buffering it as prompt text. Mirror that behavior deterministically.
			terminal.write(null, { ctrl: true, name: "u" });
			writeLine("AGENT LAB NATIVE APPROVAL RESPONSE SUBMITTED");
			scheduleApprovedToolCompletion("Approved native tool completed");
		} else if (nativePermissionActive && input === "\u001b") {
			nativePermissionActive = false;
			const deniedToolUseId = pendingToolUseId;
			pendingToolUseId = null;
			writeLine("AGENT LAB NATIVE APPROVAL DISMISSED");
			if (provider === "pi" && deniedToolUseId) {
				void emitHook("to_in_progress", {
					hookEventName: "PermissionDenied",
					activityText: "Pi tool approval denied",
					toolName: "AgentLab",
					toolUseId: deniedToolUseId,
				});
			}
			terminal.prompt();
		} else if (approvalOverlayActive && input === "\u001b") {
			approvalOverlayActive = false;
			process.stdout.write("\u001b[2J\u001b[H");
			writeLine("AGENT LAB APPROVAL DISMISSED");
			terminal.prompt();
		} else if (approvalOverlayActive && (input.includes("\r") || input.toLowerCase() === "y")) {
			approvalOverlayActive = false;
			terminal.write(null, { ctrl: true, name: "u" });
			process.stdout.write("\u001b[2J\u001b[H");
			writeLine("AGENT LAB APPROVAL RESPONSE SUBMITTED");
			scheduleApprovedToolCompletion("Approved tool completed");
		}
	});
	terminal.setPrompt("lab> ");
	let commandQueue = Promise.resolve();
	terminal.on("line", (line) => {
		commandQueue = commandQueue
			.then(() => executeCommand(parseFakeAgentCommand(line)))
			.catch((error: unknown) =>
				writeLine(`AGENT LAB ERROR: ${error instanceof Error ? error.message : String(error)}`),
			)
			.finally(() => {
				if (preserveRenderedPromptOnce) {
					preserveRenderedPromptOnce = false;
				} else if (!closing && !approvalOverlayActive) {
					// A hook can finish while the next command is already being typed.
					// Redraw without moving the cursor ahead of its buffered prefix.
					terminal.prompt(true);
				}
			});
	});
	terminal.on("close", () => {
		if (!closing) {
			closing = true;
			process.exit(0);
		}
	});
	terminal.prompt();
	setTimeout(() => {
		commandQueue = commandQueue.then(() => runScenario(scenario));
	}, 250).unref();
	for (const signal of [
		"SIGINT",
		"SIGTERM",
		"SIGHUP",
		...(process.platform === "win32" ? ["SIGBREAK"] : []),
	] as NodeJS.Signals[]) {
		process.once(signal, () => {
			closing = true;
			terminal.close();
			process.exit(
				signal === "SIGINT"
					? 130
					: signal === "SIGHUP"
						? 129
						: signal === "SIGTERM"
							? 143
							: signal === "SIGBREAK"
								? 149
								: 1,
			);
		});
	}
}

main().catch((error: unknown) => {
	process.stderr.write(`[agent-lab fake agent] ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
});
