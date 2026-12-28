import { z } from "zod";
import {
	DESKTOP_RESOURCE_PATHS,
	desktopResourcePathsForPlatform,
	WINDOWS_ADMISSION_ISOLATION_PATH,
	WINDOWS_CREDENTIAL_HELPER_PATH,
} from "../../desktop/scripts/desktop-resource-paths.mjs";
import { DesktopInstallationError } from "./errors.js";
import {
	type DesktopDistributionMode,
	desktopArchitectureSchema,
	desktopDistributionModeSchema,
	desktopLaunchProtocolVersion,
	desktopSha256Schema,
	desktopVersionSchema,
} from "./receipt.js";
import type { DesktopInstallationArchitecture } from "./types.js";

export const maximumDesktopManifestBytes = 128 * 1024;
export const maximumDesktopContainerBytes = 1024 * 1024 * 1024;
// Single source of truth shared with the desktop packaging scripts; see
// desktop/scripts/desktop-resource-paths.mjs.
export const desktopResourcePaths = DESKTOP_RESOURCE_PATHS;

const bundleSchema = z.strictObject({
	schemaVersion: z.literal(1),
	platform: z.enum(["darwin", "win32"]),
	arch: desktopArchitectureSchema,
	version: desktopVersionSchema,
	buildId: z.uuid(),
	sourceSha: z.string().regex(/^[a-f0-9]{40}$/u),
	sourceDirty: z.boolean(),
	desktopLaunchProtocolVersion: z.literal(desktopLaunchProtocolVersion),
	distributionMode: desktopDistributionModeSchema.optional(),
	signedDistribution: z.boolean(),
	expectedTeamId: z
		.string()
		.regex(/^[A-Z0-9]{10}$/u)
		.nullable(),
	updateAuthority: z.literal("npm"),
	channel: z.enum(["stable", "preview"]),
	electronVersion: desktopVersionSchema,
	nodeVersion: desktopVersionSchema,
	nodeAbi: z.string().regex(/^\d{1,4}$/u),
	minimumMacOSVersion: z
		.string()
		.max(20)
		.regex(/^\d+\.\d+(?:\.\d+)?$/u)
		.optional(),
	runtimeLockSha256: desktopSha256Schema,
	nodeArchive: z.object({ filename: z.string().max(200), sha256: desktopSha256Schema }),
});

const releaseManifestSchema = bundleSchema.extend({
	appPath: z.string().max(4096).optional(),
	nativeAdmission: z.strictObject({
		schemaVersion: z.literal(1),
		bootstrapSha256: desktopSha256Schema,
		hostSha256: desktopSha256Schema,
	}),
	distribution: z.enum(["ad-hoc", "signed-notarized", "windows-unsigned"]),
	fuses: z.object({
		RunAsNode: z.literal(false),
		EnableNodeOptionsEnvironmentVariable: z.literal(false),
		EnableNodeCliInspectArguments: z.literal(false),
		EnableCookieEncryption: z.literal(true),
		EnableEmbeddedAsarIntegrityValidation: z.literal(true),
		OnlyLoadAppFromAsar: z.literal(true),
		GrantFileProtocolExtraPrivileges: z.literal(false),
	}),
	checksums: z.record(z.string().max(200), desktopSha256Schema),
	artifacts: z
		.array(
			z.object({
				path: z.string().max(200),
				bytes: z.number().int().positive().max(maximumDesktopContainerBytes),
				sha256: desktopSha256Schema,
			}),
		)
		.max(8),
});

export type DesktopBundleMetadata = z.infer<typeof bundleSchema>;
export type DesktopReleaseManifest = z.infer<typeof releaseManifestSchema>;
export type DesktopReleaseDistribution = DesktopReleaseManifest["distribution"];

/** Only legacy signed bundles infer a public mode; old prototypes remain local. */
export function desktopBundleDistributionMode(bundle: {
	distributionMode?: DesktopDistributionMode;
	signedDistribution: boolean;
}): DesktopDistributionMode {
	return bundle.distributionMode ?? (bundle.signedDistribution ? "signed" : "local");
}

function distributionMetadataAgrees(bundle: DesktopBundleMetadata): boolean {
	return desktopBundleDistributionMode(bundle) === "signed"
		? bundle.signedDistribution && bundle.expectedTeamId !== null
		: !bundle.signedDistribution && bundle.expectedTeamId === null;
}

export function validateDesktopBundleMetadata(
	raw: unknown,
	version: string,
	arch: DesktopInstallationArchitecture,
	platform: "darwin" | "win32" = "darwin",
): DesktopBundleMetadata {
	const parsed = bundleSchema.safeParse(raw);
	if (!parsed.success) {
		throw new DesktopInstallationError(
			"invalid_artifact",
			"The app has missing or invalid desktop metadata. Build a fresh matching app with npm desktop launch support, then import it with --from.",
		);
	}
	if (
		parsed.data.platform !== platform ||
		(platform === "darwin" && !parsed.data.minimumMacOSVersion) ||
		parsed.data.version !== version ||
		parsed.data.arch !== arch ||
		!distributionMetadataAgrees(parsed.data)
	) {
		throw new DesktopInstallationError(
			"invalid_artifact",
			`The app must match npm version ${version} and ${platform}-${arch}.`,
		);
	}
	return parsed.data;
}

export function validateDesktopReleaseManifest(
	raw: unknown,
	version: string,
	arch: DesktopInstallationArchitecture,
	expectedDistribution: DesktopReleaseDistribution = "signed-notarized",
): DesktopReleaseManifest {
	const parsed = releaseManifestSchema.safeParse(raw);
	if (!parsed.success)
		throw new DesktopInstallationError("invalid_artifact", "The desktop release manifest is invalid.");
	const manifest = parsed.data;
	const stable = !version.includes("-");
	const platform = expectedDistribution === "windows-unsigned" ? "win32" : "darwin";
	if (
		manifest.platform !== platform ||
		manifest.version !== version ||
		manifest.arch !== arch ||
		manifest.sourceDirty ||
		manifest.distribution !== expectedDistribution ||
		!distributionMetadataAgrees(manifest) ||
		(expectedDistribution === "ad-hoc" || expectedDistribution === "windows-unsigned"
			? manifest.distributionMode !== expectedDistribution
			: desktopBundleDistributionMode(manifest) !== "signed") ||
		manifest.channel !== (stable ? "stable" : "preview") ||
		desktopResourcePathsForPlatform(platform, {
			legacyWindows: !manifest.checksums[WINDOWS_CREDENTIAL_HELPER_PATH],
			legacyAdmissionIsolation: !manifest.checksums[WINDOWS_ADMISSION_ISOLATION_PATH],
		}).some((path) => !manifest.checksums[path])
	) {
		throw new DesktopInstallationError(
			"invalid_artifact",
			"The desktop release identity or distribution policy does not match this npm version.",
		);
	}
	const name = desktopContainerName(version, arch, platform);
	if (manifest.artifacts.filter((artifact) => artifact.path === name).length !== 1) {
		throw new DesktopInstallationError(
			"invalid_artifact",
			"The release manifest does not contain the exact matching desktop archive.",
		);
	}
	return manifest;
}

export function desktopContainerName(
	version: string,
	arch: DesktopInstallationArchitecture,
	platform: "darwin" | "win32" = "darwin",
): string {
	return `Quarterdeck-${version}-${platform}-${arch}.${platform === "win32" ? "zip" : "dmg"}`;
}
