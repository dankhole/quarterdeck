import { dirname, join } from "node:path";
import { z } from "zod";
import {
	hasWindowsStorageReserve,
	windowsDispatcherNames,
	windowsInstallationLimits,
} from "../../desktop/scripts/windows-installation-policy.mjs";
import { DesktopInstallationError } from "./errors.js";
import { desktopPhysicalFileSystem as fs } from "./files.js";
import { validateDesktopDirectoryAncestors } from "./path-safety.js";
import { desktopPathExists } from "./transaction-files.js";
import { directoryIdentity, fileIdentity, inventory, retain, safeNames } from "./windows-retirement-tree.js";
import {
	readWindowsSelection,
	type WindowsInstallationContext,
	windowsPayloadPath,
	windowsSelectionSchema,
} from "./windows-selection.js";

const reservationId = z.uuidv4().lowercase();

export async function retirementLayout({ root, appPath }: WindowsInstallationContext) {
	const { device } = await directoryIdentity(root);
	const selected = await readWindowsSelection(root);
	async function names(path: string) {
		await validateDesktopDirectoryAncestors(path);
		if (!(await desktopPathExists(path))) return [];
		await directoryIdentity(path, device);
		return safeNames(path);
	}
	const retired = new Set<string>();
	for (const name of await names(join(root, "retired"))) {
		await fileIdentity(join(root, "retired", name), device);
		// Older writes could stop before rename. Leave these private files untouched;
		// only a published record can account for a generation or authorize deletion.
		if (name.startsWith(".json-") && reservationId.safeParse(name.slice(".json-".length)).success) continue;
		const id = name.slice(0, -5);
		if (
			!name.endsWith(".json") ||
			!windowsSelectionSchema.shape.installId.safeParse(id).success ||
			id === selected?.installId
		)
			retain();
		retired.add(id);
	}
	// Missing retired folders can mean a partial deletion. Extra folders never
	// grant authority, even if they look like another installation UUID.
	const versions = await names(join(appPath, "versions"));
	const generations = await names(join(root, "generations"));
	for (const id of [...versions, ...generations]) {
		if (id !== selected?.installId && !retired.has(id)) retain();
	}
	if (selected) {
		const stable = await names(appPath);
		if (
			!versions.includes(selected.installId) ||
			!generations.includes(selected.installId) ||
			stable.length !== windowsDispatcherNames.length + 1 ||
			![...windowsDispatcherNames, "versions"].every((name) => stable.includes(name))
		)
			retain();
	}
	return { selected, retired, versions, device };
}

async function storage(ctx: WindowsInstallationContext, includeSelected: boolean) {
	const { selected, retired, versions, device } = await retirementLayout(ctx);
	const count = retired.size + Number(includeSelected && !!selected);
	if (includeSelected && count > windowsInstallationLimits.retiredBuilds) retain();
	let bytes = 0;
	for (const id of versions) {
		if (id === selected?.installId && !includeSelected) continue;
		const payload = windowsPayloadPath(ctx.appPath, id);
		await directoryIdentity(dirname(payload), device);
		if ((await safeNames(dirname(payload))).some((name) => name !== "app")) retain();
		if (await desktopPathExists(payload)) {
			await directoryIdentity(payload, device);
			bytes += (await inventory(payload, device)).bytes;
		} else if (id === selected?.installId) retain();
	}
	return { count, bytes, device };
}

/** Read-only accounting; status never takes admission or triggers cleanup. */
export async function windowsRetirementStatus(ctx: WindowsInstallationContext) {
	try {
		const { count, bytes } = await storage(ctx, false);
		return { count, bytes, deferred: count > 0 };
	} catch {
		return { count: 0, bytes: 0, deferred: true };
	}
}

/** The candidate is already staged on disk. Budget the current selection as
 * retained, never assume any successful reclamation, and leave a free reserve. */
export async function assertWindowsStorageAvailable(ctx: WindowsInstallationContext, stagedApp: string): Promise<void> {
	try {
		if (await desktopPathExists(join(ctx.root, "transaction.json"))) retain();
		const { bytes, device } = await storage(ctx, true);
		if (bytes > windowsInstallationLimits.retainedBytes) retain();
		await directoryIdentity(stagedApp, device);
		await directoryIdentity(dirname(ctx.appPath), device);
		await inventory(stagedApp, device);
		const disk = await fs.statfs(stagedApp, { bigint: true });
		if (!hasWindowsStorageReserve(disk, "staged")) retain();
	} catch {
		throw new DesktopInstallationError(
			"incomplete_installation",
			"Windows installation storage could not be verified or is full. Free at least 1 GiB after staging, close commands using earlier builds, and retry. Keep installation records intact. The limit is eight retained builds or 6 GiB.",
		);
	}
}
