import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { WINDOWS_ADMISSION_ISOLATION_PATH } from "../../desktop/scripts/desktop-resource-paths.mjs";
import { getDesktopAdmissionDescriptor } from "./admission.js";
import { DesktopInstallationError } from "./errors.js";
import { desktopFileSha256, desktopPhysicalFileSystem as fs } from "./files.js";
import { validateDesktopDirectoryAncestors } from "./path-safety.js";

/** Keep the same open lock, but prohibit implicit inheritance by unrelated
 * children. Call once before either participant starts any managed commands.
 * The result reports whether Windows also confirmed the process's shutdown level and flags. */
export async function isolateWindowsAdmission(
	payload: string,
	digest: string | undefined,
	fd: 198 | 4,
): Promise<boolean> {
	const path = join(payload, "host/resources", WINDOWS_ADMISSION_ISOLATION_PATH);
	try {
		await validateDesktopDirectoryAncestors(dirname(path));
		const info = await fs.lstat(path);
		if (
			process.platform === "win32" &&
			digest &&
			info.isFile() &&
			info.nlink === 1 &&
			(await desktopFileSha256(path)) === digest &&
			getDesktopAdmissionDescriptor()?.fd === fd
		) {
			const native: unknown = createRequire(import.meta.url)(path);
			if (native && typeof native === "object" && "isolatedFd" in native && native.isolatedFd === fd) {
				return "shutdownLevel" in native && native.shutdownLevel === (fd === 198 ? 0x300 : 0x180);
			}
		}
	} catch {
		// A missing, changed or unloadable module cannot authorize work.
	}
	throw new DesktopInstallationError(
		"installation_changed",
		"Quarterdeck could not isolate its Windows installation lock. Quit the app and repair the matching npm installation.",
	);
}
