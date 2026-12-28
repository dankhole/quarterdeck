import { win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isFileSystemPathWithin } from "../../src/core/path-comparison.js";
import type { DesktopAdmissionDescriptor } from "../../src/desktop-install/admission.js";
import {
	createDesktopInstallationService,
	type DesktopInstallation,
	DesktopInstallationError,
	validateDesktopInstallationForLaunch,
	validateDesktopNativeAdmission,
} from "../../src/desktop-install/index.js";
import { desktopSha256Schema } from "../../src/desktop-install/receipt.js";
import { desktopAppLayout } from "./app-layout.js";

export type DesktopInstallationAdmission =
	| (DesktopAdmissionDescriptor &
			({ installId: string; selectorSha256: string } | { installId?: never; selectorSha256?: never }))
	| null;

export interface DesktopInstallationPreflight {
	installation: DesktopInstallation | null;
	admission: DesktopInstallationAdmission;
}

interface DesktopInstallationPreflightInput {
	/** Physical root of the currently executing package. */
	appPath: string;
	version: string;
	synthetic: boolean;
	syntheticRoot?: string;
	platform?: NodeJS.Platform;
}

interface DesktopInstallationPreflightServices {
	validateAdmission: typeof validateDesktopNativeAdmission;
	validateInstallation: typeof validateDesktopInstallationForLaunch;
}

function changed(): never {
	throw new DesktopInstallationError(
		"installation_changed",
		"The selected Quarterdeck installation changed. Quit Quarterdeck and run quarterdeck --desktop again.",
	);
}

/** Revalidation cannot adopt another selection, even if the replacement has identical bytes. */
export function assertSameDesktopInstallation(
	pinned: DesktopInstallationPreflight,
	current: DesktopInstallationPreflight,
): void {
	if (!isDeepStrictEqual(pinned, current)) changed();
}

/** The lab's bootstrap is compiled for a private profile, never the user's installation. */
function labValidator(appPath: string, lock: string, tempRoot: string) {
	const local = win32.join(tempRoot, "native-profile", "AppData", "Local");
	const managedRoot = win32.join(local, "Quarterdeck", "installation");
	if (appPath !== win32.join(local, "Programs", "Quarterdeck") || lock !== win32.join(managedRoot, "admission.lock"))
		changed();
	return createDesktopInstallationService({
		platform: "win32",
		arch: process.arch,
		managedRoot,
		appPath,
		runCommand: async () => changed(),
		download: async () => changed(),
	}).validateDesktopInstallationForLaunch;
}

/** Dock startup resolves its recorded package owner directly, before reading or starting the bundled runtime. */
export async function preflightDesktopInstallation(
	input: DesktopInstallationPreflightInput,
	services: DesktopInstallationPreflightServices = {
		validateAdmission: validateDesktopNativeAdmission,
		validateInstallation: validateDesktopInstallationForLaunch,
	},
): Promise<DesktopInstallationPreflight> {
	const platform = input.platform ?? process.platform;
	const { appPath, installId } = desktopAppLayout(input.appPath, platform);
	const selectorSha256 = platform === "win32" ? process.env.QUARTERDECK_INSTALLATION_SELECTOR_SHA256 : undefined;
	const admission = await services.validateAdmission({
		appPath,
		synthetic: input.synthetic,
		...(installId ? { fd: 198 } : {}),
	});
	if (platform === "win32" && process.env.QUARTERDECK_INSTALLATION_ID !== installId) changed();
	if (installId ? !desktopSha256Schema.safeParse(selectorSha256).success : selectorSha256 !== undefined) changed();
	if (admission === null) {
		// Only non-generation synthetic packages may use the native validator's explicit exemption.
		if (input.synthetic && !installId) return { installation: null, admission: null };
		throw new DesktopInstallationError(
			"incomplete_installation",
			"Quarterdeck did not obtain installation admission. Quit the app, then run quarterdeck desktop install.",
		);
	}
	let validate = services.validateInstallation;
	if (input.synthetic && input.syntheticRoot) {
		if (installId) validate = labValidator(appPath, admission.path, input.syntheticRoot);
		else if (
			isFileSystemPathWithin(input.syntheticRoot, appPath, platform) &&
			isFileSystemPathWithin(input.syntheticRoot, admission.path, platform)
		)
			return { installation: null, admission };
	}
	const installation = await validate({ appPath, version: input.version });
	if (installation.appPath !== appPath) changed();
	if (!installId) {
		if (installation.physicalAppPath !== undefined || installation.windowsSelectorSha256 !== undefined) changed();
		return { installation, admission };
	}
	if (
		admission.fd !== 198 ||
		!selectorSha256 ||
		installation.windowsSelectorSha256 !== selectorSha256 ||
		installation.installId !== installId ||
		installation.physicalAppPath !== input.appPath ||
		installation.receiptPath !== win32.join(win32.dirname(admission.path), "generations", installId, "receipt.json")
	)
		changed();
	return { installation, admission: { ...admission, installId, selectorSha256 } };
}
