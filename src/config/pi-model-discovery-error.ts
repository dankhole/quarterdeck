import { SUPPORTED_PI_VERSIONS } from "../core/agent-catalog.js";

const messages = {
	missing: "Quarterdeck could not find Pi.",
	version: `Model discovery requires a supported Pi release: ${SUPPORTED_PI_VERSIONS.join(", ")}.`,
	installation: "Quarterdeck could not verify the selected Pi installation for model discovery.",
	probe: "Quarterdeck could not check the installed Pi version.",
	launch: "Quarterdeck could not run the Pi model discovery helper.",
	settings: "Pi model discovery could not read or validate Pi settings.",
	catalog: "Pi model discovery could not read or resolve Pi model metadata.",
	timeout: "Pi model discovery timed out.",
	format: "Pi model discovery returned an invalid catalog.",
} as const;

export function isPiModelDiscoveryReason(value: unknown): value is keyof typeof messages {
	return typeof value === "string" && Object.hasOwn(messages, value);
}

/** Only these fixed reasons cross the discovery boundary; never attach the native error. */
export class PiModelDiscoveryError extends Error {
	constructor(readonly reason: keyof typeof messages) {
		super(messages[reason]);
		this.name = "PiModelDiscoveryError";
	}
}

export const piDiscoveryExit = { settings: 40, catalog: 41, timeout: 42 } as const;
