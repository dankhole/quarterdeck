import type { BigIntStatsFs, Dirent } from "node:fs";
import type { WindowsSelection } from "../../src/desktop-install/windows-selection.js";

export declare const windowsDispatcherNames: readonly string[];
export declare const windowsInstallationLimits: Readonly<{
	metadataBytes: number;
	dispatcherBytes: number;
	payloadBytes: number;
	inventoryEntries: number;
	pathLength: number;
	retiredBuilds: number;
	retainedBytes: number;
}>;
export declare function hasWindowsStorageReserve(
	disk: Pick<BigIntStatsFs, "bsize" | "bavail">,
	phase: "before-staging" | "staged",
): boolean;
export declare function safeWindowsDirectoryEntries(entries: readonly Dirent[]): boolean;
export declare function windowsSelectorBytes(selector: WindowsSelection): Buffer;
export declare function windowsDispatcherCapabilities(bytes: Buffer): {
	supportsSelector: boolean;
	forwardsSelector: boolean;
};
export declare function windowsVersionParts(version: string): string[];
export declare function isWindowsDowngrade(candidate: string, installed: string): boolean;
