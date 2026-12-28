import { posix, win32 } from "node:path";
import { desktopLaunchInstallIdSchema } from "../../src/shared/desktop-launch-contract.js";

/** Derive the public root only from the loaded package, never from a request or environment path. */
export function desktopAppLayout(physicalAppPath: string, platform: NodeJS.Platform = process.platform) {
	if (platform === "win32") {
		const generation = win32.dirname(physicalAppPath);
		const versions = win32.dirname(generation);
		if (win32.basename(versions).toLowerCase() === "versions") {
			const appPath = win32.dirname(versions);
			const installId = desktopLaunchInstallIdSchema.parse(win32.basename(generation));
			if (!win32.isAbsolute(appPath) || win32.join(appPath, "versions", installId, "app") !== physicalAppPath)
				throw new Error("Invalid Windows installation path.");
			return { appPath, installId };
		}
	}
	return { appPath: physicalAppPath };
}

/** Resolve the physical package root, never by trimming a platform-specific path string. */
export function desktopAppRoot(appAsarPath: string, platform: NodeJS.Platform = process.platform): string {
	const paths = platform === "win32" ? win32 : posix;
	if (platform !== "darwin" && platform !== "win32") throw new Error("Unsupported desktop platform.");
	const resources = paths.dirname(appAsarPath);
	if (paths.basename(appAsarPath) !== "app.asar" || !paths.isAbsolute(appAsarPath))
		throw new Error("Npm desktop launching requires a packaged Quarterdeck app.");
	if (platform === "win32" && paths.basename(resources).toLowerCase() === "resources") {
		const host = paths.dirname(resources);
		return paths.basename(host).toLowerCase() === "host" ? paths.dirname(host) : host;
	}
	if (
		platform === "darwin" &&
		paths.basename(resources) === "Resources" &&
		paths.basename(paths.dirname(resources)) === "Contents"
	) {
		const root = paths.resolve(resources, "..", "..");
		if (root.endsWith(".app")) return root;
	}
	throw new Error("Npm desktop launching requires a packaged Quarterdeck app.");
}
