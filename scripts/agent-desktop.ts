#!/usr/bin/env node

import { Command } from "commander";

import { runDesktopAllTasks } from "./agent-lab/desktop-all-tasks";
import { runDesktopIntegrations } from "./agent-lab/desktop-integrations";
import { runDesktopSmoke } from "./agent-lab/desktop-smoke";
import { runDesktopStartupComparison } from "./agent-lab/desktop-startup-run";
import { DesktopAgentModeSchema } from "./agent-lab/desktop-types";
import { runWindowsNativePaste } from "./agent-lab/desktop-windows-native-paste";

const program = new Command("agent-desktop").description(
	"Isolated packaged Electron Agent Lab; never attaches to the user's application.",
);

program
	.command("smoke")
	.description("Exercise a packaged desktop app with synthetic state and always stop it")
	.requiredOption("--app <path>", "Packaged Quarterdeck .app or Windows application directory")
	.option("--name <name>", "Artifact run name", "desktop-smoke")
	.option("--keep-temp", "Retain synthetic data after cleanup")
	.option("--show-window", "Show and focus the isolated window for explicit native visibility checks")
	.option("--no-agent", "Limit the smoke to startup, shortcuts, window, and renderer lifecycle")
	.option("--npm-launch", "Check typed npm project handoff and installation identity with hidden synthetic state")
	.option("--manual-shells", "Check Home/Detail shell panel lifetime without a task agent")
	.option("--task-workspace", "Check isolated task commands, previews, transcripts, diff and Trash without providers")
	.option("--compare-window", "Check an independent hidden read-only Compare window; requires --no-agent")
	.option("--appearance", "Check appearance across Settings, reload, and Compare on hidden macOS; requires --no-agent")
	.option("--markdown-document", "Check standalone Markdown editing on macOS; requires hidden --no-agent")
	.option("--notifications", "Check hidden desktop tone intent, Settings volume, and muted events with a fake task")
	.option(
		"--review-task",
		"Check saved Review detail, edited Start, and automatic chat resume from Trash with a fake task",
	)
	.option("--native-experience", "Check keyboard navigation, enlarged text, and visible close/reopen when requested")
	.option("--performance", "Measure hidden packaged desktop idle CPU/RSS, task navigation and available terminal ACKs")
	.option("--fake-pi", "Check isolated fake Pi lifecycle and exact cold runtime recovery on macOS")
	.option("--main-loss", "Verify fake-provider recovery after exact isolated app process loss")
	.option("--windows-terminal-focus", "Check hidden Windows chat focus and PTY input after navigation and dialogs")
	.option(
		"--windows-task-relaunch",
		"Check two live fake tasks across hidden Windows Close, Quit, and Quit during automatic resume, relaunching after each",
	)
	.option("--session-recovery", "Check explicit acknowledgement after isolated unclean startup; requires --no-agent")
	.option(
		"--agent-discovery-recovery",
		"Check saved Pi choice across failed discovery and refresh on hidden macOS; requires --no-agent",
	)
	.option("--provider <mode>", "Provider mode: fake, real-codex, or real-claude", "fake")
	.option("--json", "Print artifact references as JSON")
	.action(
		async (options: {
			app: string;
			name: string;
			keepTemp?: boolean;
			showWindow?: boolean;
			nativeExperience?: boolean;
			performance?: boolean;
			fakePi?: boolean;
			mainLoss?: boolean;
			sessionRecovery?: boolean;
			agentDiscoveryRecovery?: boolean;
			windowsTerminalFocus?: boolean;
			windowsTaskRelaunch?: boolean;
			npmLaunch?: boolean;
			manualShells?: boolean;
			taskWorkspace?: boolean;
			compareWindow?: boolean;
			appearance?: boolean;
			markdownDocument?: boolean;
			notifications?: boolean;
			reviewTask?: boolean;
			agent: boolean;
			json?: boolean;
			provider: string;
		}) => {
			const result = await runDesktopSmoke({
				appPath: options.app,
				name: options.name,
				keepTemp: options.keepTemp,
				includeAgent: options.agent,
				showWindow: options.showWindow,
				nativeExperience: options.nativeExperience,
				performance: options.performance,
				fakePi: options.fakePi,
				mainLoss: options.mainLoss,
				sessionRecovery: options.sessionRecovery,
				agentDiscoveryRecovery: options.agentDiscoveryRecovery,
				windowsTerminalFocus: options.windowsTerminalFocus,
				windowsTaskRelaunch: options.windowsTaskRelaunch,
				npmLaunch: options.npmLaunch,
				manualShells: options.manualShells,
				taskWorkspace: options.taskWorkspace,
				compareWindow: options.compareWindow,
				appearance: options.appearance,
				markdownDocument: options.markdownDocument,
				notifications: options.notifications,
				reviewTask: options.reviewTask,
				agentMode: DesktopAgentModeSchema.parse(options.provider),
			});
			process.stdout.write(
				options.json
					? `${JSON.stringify(result, null, 2)}\n`
					: `Desktop smoke passed. Evidence: ${result.manifestPath}\n`,
			);
		},
	);

program
	.command("startup")
	.description("Compare fresh hidden Windows launches and first Git/Files navigation with no task agent")
	.requiredOption("--app <path>", "Packaged Windows candidate directory")
	.requiredOption("--baseline <path>", "Distinct packaged Windows baseline directory")
	.option("--pairs <count>", "Paired launches, 2–10; four balances build and surface order", "4")
	.option("--dirty", "Modify example.ts before every launch and wait for its diff in Git")
	.option("--json", "Print timing summary and evidence path as JSON")
	.action(async (options: { app: string; baseline: string; pairs: string; dirty?: boolean; json?: boolean }) => {
		const result = await runDesktopStartupComparison(
			options.baseline,
			options.app,
			Number(options.pairs),
			options.dirty,
		);
		process.stdout.write(
			options.json ? `${JSON.stringify(result, null, 2)}\n` : `Startup comparison: ${result.reportPath}\n`,
		);
	});

program
	.command("desktop-integrations")
	.description("Capture project integration screens in hidden macOS Agent Lab with synthetic data")
	.requiredOption("--app <path>", "Fresh local packaged Quarterdeck application")
	.option("--json", "Print artifact references as JSON")
	.action(async (options: { app: string; json?: boolean }) => {
		const result = await runDesktopIntegrations(options.app);
		process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.manifestPath}\n`);
	});

program
	.command("desktop-all-tasks")
	.description("Check cross-project task attention and navigation in a hidden synthetic desktop")
	.requiredOption("--app <path>", "Fresh local packaged Quarterdeck application")
	.option("--json", "Print artifact references as JSON")
	.action(async (options: { app: string; json?: boolean }) => {
		const result = await runDesktopAllTasks(options.app);
		process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.manifestPath}\n`);
	});

program
	.command("windows-native-paste")
	.description("Manually verify physical Ctrl+V; never run on a daily-use desktop or in CI")
	.requiredOption("--app <path>", "Fresh local packaged Windows application directory")
	.requiredOption("--disposable-desktop <computer-name>", "Explicitly chosen disposable Windows computer name")
	.action(async (options: { app: string; disposableDesktop: string }) => {
		const manifest = await runWindowsNativePaste(options.app, options.disposableDesktop);
		process.stdout.write(`Physical paste probe passed. Evidence: ${manifest}\n`);
	});

await program.parseAsync().catch((error: unknown) => {
	process.stderr.write(`[agent-desktop] ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
});
