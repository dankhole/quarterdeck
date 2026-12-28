import { dirname, join, resolve } from "node:path";
import { installWindowsSnapshotReader } from "../core/windows-native-process-snapshot.js";
import { validateDesktopNativeAdmission } from "./admission.js";
import { DesktopInstallationError } from "./errors.js";
import { desktopBootstrapPath } from "./layout.js";
import { desktopPathExists } from "./transaction-files.js";
import { isolateWindowsAdmission } from "./windows-admission-isolation.js";
import {
	assertWindowsDispatcher,
	readWindowsSelection,
	selectedWindowsReceipt,
	windowsIsolationDigest,
	windowsPayloadPath,
	windowsSelectorSha256,
} from "./windows-selection.js";

/** Runtime and maintenance helpers inherit the active gate on fd 4. Bind both
 * the CLI and the native metadata reader to the same immutable Node bundle. */
export async function admitDesktopHelper(): Promise<void> {
	const synthetic = process.env.QUARTERDECK_AGENT_LAB === "1";
	const id = process.env.QUARTERDECK_INSTALLATION_ID;
	const selectorSha256 = process.env.QUARTERDECK_INSTALLATION_SELECTOR_SHA256;
	const windows = process.platform === "win32";
	const admission = await validateDesktopNativeAdmission({ synthetic, ...(windows ? { fd: 4 } : {}) });
	if (!windows || (!admission && synthetic && id === undefined && selectorSha256 === undefined)) return;
	function changed(): never {
		throw new DesktopInstallationError(
			"installation_changed",
			"The Windows helper does not match the admitted desktop generation.",
		);
	}
	if (!admission || !id || !selectorSha256) return changed();
	const root = dirname(admission.path);
	const app = resolve(root, "../../Programs/Quarterdeck");
	const journal = join(root, "transaction.json");
	const verifySelection = async () => {
		const selected = await readWindowsSelection(root);
		if (
			!selected ||
			selected.installId !== id ||
			windowsSelectorSha256(selected) !== selectorSha256 ||
			(await desktopPathExists(journal))
		)
			return changed();
		return selected;
	};
	const selected = await verifySelection();
	const payload = windowsPayloadPath(app, id);
	const reader = desktopBootstrapPath(payload, "win32");
	const runtime = dirname(reader);
	if (
		process.execPath.toLowerCase() !== join(runtime, "bin/node.exe").toLowerCase() ||
		process.argv[1]?.toLowerCase() !== join(runtime, "dist/cli.js").toLowerCase()
	)
		return changed();
	const receipt = await selectedWindowsReceipt(root, app, selected);
	// A digest alone also matches an alias outside the admitted generation.
	if (receipt.windowsLauncherSha256 !== (await assertWindowsDispatcher(reader).catch(changed))) return changed();
	await isolateWindowsAdmission(payload, await windowsIsolationDigest(root, receipt), 4);
	await verifySelection();
	installWindowsSnapshotReader(reader);
}
