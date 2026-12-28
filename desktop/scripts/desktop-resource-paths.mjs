/**
 * Single source of truth for the desktop app's packaged resource list. Recorded
 * (checksummed) at package time by `artifact-manifest.mjs`, re-verified by
 * `verify-artifact.mjs`, and checked again by the npm-installed CLI at runtime
 * against a paired desktop install (`src/desktop-install/metadata.ts`'s
 * `desktopResourcePaths`, which imports this same array). Add a new packaged
 * resource here once; every consumer picks it up automatically.
 */
export const DESKTOP_RESOURCE_PATHS = [
	"app.asar",
	"runtime/bin/node",
	"runtime/bin/nodeHost",
	"runtime/installation-admission",
	"runtime/dist/build-manifest.json",
	"runtime/dist/cli.js",
	"runtime/dist/hooks.js",
	"runtime/dist/web-ui/index.html",
	"runtime/bundle-manifest.json",
	"runtime/release-policy.json",
];

export const WINDOWS_ADMISSION_ISOLATION_PATH = "runtime/admission-isolation.node";
export const WINDOWS_CREDENTIAL_HELPER_PATH = "runtime/dist/credential-store-windows.ps1";

export function desktopResourcePathsForPlatform(
	platform,
	{ legacyWindows = false, legacyAdmissionIsolation = false } = {},
) {
	if (platform === "darwin") return DESKTOP_RESOURCE_PATHS;
	if (platform !== "win32") throw new Error("Unsupported desktop resource platform.");
	return [
		...DESKTOP_RESOURCE_PATHS.filter((path) => path !== "runtime/bin/nodeHost").map((path) =>
			["runtime/bin/node", "runtime/installation-admission"].includes(path) ? `${path}.exe` : path,
		),
		"desktop-shell.json",
		...(legacyWindows ? [] : [WINDOWS_CREDENTIAL_HELPER_PATH]),
		...(legacyAdmissionIsolation ? [] : [WINDOWS_ADMISSION_ISOLATION_PATH]),
	];
}
