import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { win32 } from "node:path";
import { type DesktopInstallation, DesktopInstallationError } from "../../src/desktop-install/index.js";
import {
	type DesktopLaunchAppIdentity,
	desktopLaunchAppIdentitySchema,
} from "../../src/shared/desktop-launch-contract.js";
import { desktopAppLayout, desktopAppRoot } from "./app-layout.js";
import { readRuntimeBundle } from "./runtime-bundle.js";

/** Actual selected package bytes bind npm launch requests, including a same-version local rebuild. */
export async function readDesktopLaunchAppIdentity(
	appAsarPath: string,
	resourceRoot: string,
	version: string,
	arch: string,
	readArchive: (path: string) => Promise<Buffer>,
	platform: NodeJS.Platform = process.platform,
): Promise<DesktopLaunchAppIdentity> {
	const physicalRoot = desktopAppRoot(appAsarPath, platform);
	const layout = desktopAppLayout(physicalRoot, platform);
	const canonical = await realpath(physicalRoot);
	const bundle = readRuntimeBundle(resourceRoot, version, arch, platform);
	if (layout.installId) {
		const resources = win32.join(physicalRoot, "host", "resources");
		if (
			canonical !== physicalRoot ||
			appAsarPath !== win32.join(resources, "app.asar") ||
			resourceRoot !== win32.join(resources, "runtime") ||
			bundle.root !== resourceRoot
		)
			throw new Error("The desktop resources do not belong to the loaded generation.");
	}
	return desktopLaunchAppIdentitySchema.parse({
		version,
		arch,
		...(layout.installId ? layout : { appPath: canonical }),
		buildId: bundle.buildId,
		appAsarSha256: createHash("sha256")
			.update(await readArchive(appAsarPath))
			.digest("hex"),
	});
}

/** Start-menu launches have no CLI request; the actual loaded bytes must still match the selection. */
export function assertDesktopGenerationIdentity(
	installation: DesktopInstallation,
	identity: DesktopLaunchAppIdentity | null,
	executable: string,
): void {
	if (
		!identity ||
		!installation.physicalAppPath ||
		executable !== win32.join(installation.physicalAppPath, "host", "Quarterdeck.exe") ||
		identity.installId !== installation.installId ||
		identity.appPath !== installation.appPath ||
		identity.version !== installation.version ||
		identity.arch !== installation.arch ||
		identity.buildId !== installation.buildId ||
		identity.appAsarSha256 !== installation.appAsarSha256
	)
		throw new DesktopInstallationError(
			"installation_changed",
			"The running Quarterdeck app does not match its selected installation. Quit Quarterdeck and repair the npm installation.",
		);
}
