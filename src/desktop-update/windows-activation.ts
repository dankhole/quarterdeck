import { z } from "zod";
import { desktopSha256Schema, desktopVersionSchema } from "../desktop-install/receipt.js";
import type { DesktopInstallation } from "../desktop-install/types.js";
import {
	type WindowsSelection,
	windowsSelectionSchema,
	windowsSelectorSha256,
} from "../desktop-install/windows-selection.js";

// One canonical ASCII line on foreground npm stdout. This is evidence of hook
// completion, not a substitute for reading the selected receipt and live pair.
const prefix = "[quarterdeck-windows-activation] ";
const maximumLineBytes = 512;
const activationSchema = z.strictObject({
	schemaVersion: z.literal(1),
	previousInstallId: windowsSelectionSchema.shape.installId,
	previousSelectorSha256: desktopSha256Schema,
	installId: windowsSelectionSchema.shape.installId,
	selectorSha256: desktopSha256Schema,
	version: desktopVersionSchema,
});
export type WindowsActivation = z.infer<typeof activationSchema>;

export function formatWindowsActivation(previous: WindowsSelection, installation: DesktopInstallation): string {
	const activation = activationSchema.parse({
		schemaVersion: 1,
		previousInstallId: previous.installId,
		previousSelectorSha256: windowsSelectorSha256(previous),
		installId: installation.installId,
		selectorSha256: installation.windowsSelectorSha256,
		version: installation.version,
	});
	return prefix + JSON.stringify(activation);
}

/** Retain at most one receipt and the bounded start of a split line, never an npm log. */
export class WindowsActivationReader {
	private partial = "";
	private receipt: WindowsActivation | undefined;
	private invalid = false;

	write(chunk: Buffer): void {
		if (this.invalid) return;
		const text = this.partial + chunk.toString("latin1");
		let start = 0;
		for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
			if (text.startsWith(prefix, start)) {
				if (this.receipt || end - start > maximumLineBytes) this.invalid = true;
				else {
					const raw = text.slice(start + prefix.length, end).replace(/\r$/u, "");
					try {
						this.receipt = activationSchema.parse(JSON.parse(raw));
						if (JSON.stringify(this.receipt) !== raw) this.invalid = true;
					} catch {
						this.invalid = true;
					}
				}
			}
			start = end + 1;
		}
		this.partial = text.slice(start, start + maximumLineBytes + 1);
	}

	confirm(previous: WindowsSelection, targetVersion: string): WindowsActivation {
		const receipt = this.receipt;
		if (
			this.invalid ||
			this.partial.startsWith(prefix) ||
			!receipt ||
			receipt.previousInstallId !== previous.installId ||
			receipt.previousSelectorSha256 !== windowsSelectorSha256(previous) ||
			receipt.installId === previous.installId ||
			receipt.version !== targetVersion
		)
			throw new Error("npm did not confirm the Windows installation hook ran for this update.");
		return receipt;
	}
}
