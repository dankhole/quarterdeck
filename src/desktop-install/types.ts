import type { DesktopInstallationOwner } from "../shared/desktop-installation-contract.js";
import type { DesktopDistributionMode } from "./receipt.js";
import type { WindowsSelection } from "./windows-selection.js";

export type DesktopInstallationArchitecture = "arm64" | "x64";

export interface DesktopInstallationProgress {
	phase: "resolving" | "downloading" | "verifying" | "copying" | "installed";
	message: string;
}

export interface EnsureDesktopInstallationOptions {
	version: string;
	from?: string;
	owner?: DesktopInstallationOwner;
	replaceOwner?: boolean;
	/** An authenticated updater's additional precondition, never a source of launch authority. */
	expectedWindowsSelection?: WindowsSelection;
	/** Paired source links pin the pre-build selector, legacy receipt, or verified absence. */
	expectedWindowsLinkPredecessor?: string;
	onProgress?: (progress: DesktopInstallationProgress) => void;
}

export interface DesktopInstallation {
	/** Stable public path used by CLI, shortcut and update verification. */
	appPath: string;
	/** Pinned Windows payload, never a moving alias. */
	physicalAppPath?: string;
	/** Digest of the exact canonical selector verified for this Windows launch. */
	windowsSelectorSha256?: string;
	/** Receipt-pinned native module that restricts the inherited active-use handle. */
	windowsAdmissionIsolationSha256?: string;
	version: string;
	arch: DesktopInstallationArchitecture;
	source: "release" | "local";
	/** New status responses expose trust explicitly; optional for existing clients and fixtures. */
	distributionMode?: DesktopDistributionMode;
	installId: string;
	buildId: string;
	appAsarSha256: string;
	receiptPath: string;
	owner: DesktopInstallationOwner;
	cleanupPending: boolean;
}

export interface DesktopInstallCommandResult {
	stdout: string;
	stderr: string;
}

/** Internal effect boundaries; callers cannot redirect the production install root. */
export interface DesktopInstallationDependencies {
	platform: NodeJS.Platform;
	arch: string;
	managedRoot: string;
	stageIdentity?: { host: string; process: { pid: number; creationIdentity: string } };
	appPath?: string;
	owner?: DesktopInstallationOwner;
	/** Platform-owned discovery effects; recovery retries them before clearing its journal. */
	presentation?: {
		install: (appPath: string) => Promise<void>;
		uninstall: (retainedBootstrap: string) => Promise<void>;
	};
	/** Test boundary; production acquires a kernel lock using the verified native bootstrap. */
	acquireMutation?: (bootstrap: string, lockPath: string) => Promise<() => Promise<void>>;
	/** Deterministic filesystem interruption tests; production does not supply this observer. */
	checkpoint?: (
		phase: "backed_up" | "promoted" | "metadata_written" | "receipt_committed" | "cleanup_authorized",
	) => Promise<void>;
	runCommand: (command: string, args: readonly string[]) => Promise<DesktopInstallCommandResult>;
	download: (url: string, destination: string, maximumBytes: number) => Promise<void>;
}
