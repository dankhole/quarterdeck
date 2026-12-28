import type { DesktopQuitCoordinator } from "./quit-coordinator.js";
import type { DesktopRendererCommands } from "./renderer-commands.js";
import type { RuntimeSupervisor } from "./runtime-supervisor.js";

export type DesktopStartIntent = "initial" | "retry" | "restart";

/** A window retry has no authority to replace a ready helper, even before the first product document loads. */
export async function prepareDesktopRuntimeStart(options: {
	intent: DesktopStartIntent;
	selected: boolean;
	supervisor: Pick<RuntimeSupervisor, "isRunning" | "exitCleanupState">;
	coordinator: Pick<DesktopQuitCoordinator, "request" | "isNormalQuitPending">;
	verifyInstallation: () => Promise<boolean>;
}): Promise<"load" | "start" | "cancelled"> {
	const { intent, supervisor, coordinator } = options;
	if (intent === "retry" && options.selected && supervisor.exitCleanupState() === "running") return "load";
	if (intent !== "initial" && !(await options.verifyInstallation())) return "cancelled";
	if (coordinator.isNormalQuitPending()) return "cancelled";
	if (supervisor.isRunning()) {
		const result = await coordinator.request("restart");
		if (result.kind !== "clean" || coordinator.isNormalQuitPending()) return "cancelled";
	}
	return "start";
}

export interface DesktopNavigationOptions {
	load: () => Promise<void>;
	stop: () => void;
	hasCommitted: () => boolean;
	restoreSurvivingDocument: () => void;
	releaseTransition: () => void;
	product?: Pick<DesktopRendererCommands, "isInitialized" | "waitForInitialization">;
	deadlineMs?: number;
}

/** A permanent acknowledged input hold protects navigation; commit evidence determines whether old authority can return. */
export async function navigateDesktopDocument(options: DesktopNavigationOptions): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let cancellationConfirmed = true;
	try {
		await Promise.race([
			options.load(),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					try {
						options.stop();
					} catch {
						cancellationConfirmed = false;
					}
					reject(new Error("Desktop navigation deadline exceeded."));
				}, options.deadlineMs ?? 30_000);
			}),
		]);
	} catch {
		const committed = options.hasCommitted();
		if (cancellationConfirmed && !committed) {
			options.restoreSurvivingDocument();
			options.releaseTransition();
		} else if (committed && options.product?.isInitialized()) {
			// The committed document already owns draft protection even if loadURL later fails.
			return;
		}
		throw new Error("Desktop navigation did not complete.");
	} finally {
		if (timer) clearTimeout(timer);
	}
	// A proxy error page or a broken entry script can still finish loading normally.
	if (options.product && !(await options.product.waitForInitialization()))
		throw new Error("Desktop frontend did not initialize.");
}
