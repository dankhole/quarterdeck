import { z } from "zod";
import { desktopAbsolutePathSchema } from "./desktop-path-contract.js";

export const desktopBuildIdentitySchema = z.strictObject({
	schemaVersion: z.literal(1),
	version: z.string().min(1).max(96),
	buildId: z.uuid(),
	sourceSha: z.string().regex(/^[a-f0-9]{40}$/u),
	sourceDirty: z.boolean(),
});

export const desktopInstallationOwnerSchema = z.strictObject({
	kind: z.enum(["npm", "link"]),
	packageSlot: desktopAbsolutePathSchema,
	packageRoot: desktopAbsolutePathSchema,
	prefix: desktopAbsolutePathSchema,
	identity: desktopBuildIdentitySchema,
});

export type DesktopBuildIdentity = z.infer<typeof desktopBuildIdentitySchema>;
export type DesktopInstallationOwner = z.infer<typeof desktopInstallationOwnerSchema>;

/** Rechecking a previously verified pair must pin the whole Windows selector,
 * not just the generation name. In-place installations have no selector. */
export interface DesktopInstallationIdentity {
	installId: string;
	windowsSelectorSha256?: string;
}

export function sameDesktopInstallation(
	expected: DesktopInstallationIdentity,
	observed: DesktopInstallationIdentity | undefined,
): boolean {
	return (
		expected.installId === observed?.installId && expected.windowsSelectorSha256 === observed.windowsSelectorSha256
	);
}

/** Public releases have independent architecture builds; local pairs share one exact build. */
export function desktopBuildsMatch(
	owner: DesktopInstallationOwner,
	app: Pick<DesktopBuildIdentity, "version" | "buildId" | "sourceSha" | "sourceDirty">,
	source: "local" | "release",
): boolean {
	return (
		owner.identity.version === app.version &&
		owner.identity.sourceSha === app.sourceSha &&
		(source === "local" || owner.kind === "link"
			? owner.identity.buildId === app.buildId
			: !owner.identity.sourceDirty && !app.sourceDirty)
	);
}
