import { isWindowsSafePathComponent } from "./windows-path-component.js";

/** Project IDs are both directory components and keys in persisted records. */
export function isProjectIdComponent(id: string, platform: NodeJS.Platform = process.platform): boolean {
	return (
		/^[a-z0-9][a-z0-9_-]*$/i.test(id) &&
		!Object.hasOwn(Object.prototype, id) &&
		(platform !== "win32" || isWindowsSafePathComponent(id))
	);
}
