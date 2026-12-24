import { getRuntimeAgentCatalogEntry } from "../core/agent-catalog.js";
import type { RuntimePiModelsResponse } from "../core/api/pi-models.js";
import { runtimePiModelsResponseSchema } from "../core/api/pi-models.js";
import { preparePiModelDiscovery } from "./pi-model-discovery.js";
import { PiModelDiscoveryError } from "./pi-model-discovery-error.js";
import type { PiModelDiscoveryPool } from "./pi-model-discovery-pool.js";

/** Validate the isolated discovery response; never forward native model objects or raw errors. */
export function parsePiModelCatalog(stdout: string): RuntimePiModelsResponse {
	let value: unknown;
	try {
		value = JSON.parse(stdout);
	} catch {
		throw new PiModelDiscoveryError("format", "lookup");
	}
	const parsed = runtimePiModelsResponseSchema
		.pick({ models: true, defaultModel: true, defaultThinkingLevel: true })
		.safeParse(value);
	if (!parsed.success) throw new PiModelDiscoveryError("format", "lookup");
	const seen = new Set<string>();
	return {
		...parsed.data,
		models: parsed.data.models.filter((model) => {
			const key = JSON.stringify([model.provider, model.id]);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		}),
	};
}

/** Verify native package identity directly. A metadata read never starts the Pi CLI or admits a task launch. */
export async function loadPiModelCatalog(cwd: string, pool: PiModelDiscoveryPool): Promise<RuntimePiModelsResponse> {
	const pi = getRuntimeAgentCatalogEntry("pi");
	if (!pi) throw new PiModelDiscoveryError("missing", "installation");
	let discovery: Awaited<ReturnType<typeof preparePiModelDiscovery>>;
	try {
		discovery = await preparePiModelDiscovery(pi.binary, cwd);
	} catch (error) {
		if (error instanceof PiModelDiscoveryError) {
			throw new PiModelDiscoveryError(error.reason, error.reason === "launch" ? "startup" : "installation");
		}
		throw new PiModelDiscoveryError("installation", "installation");
	}
	return pool.read(discovery, cwd, parsePiModelCatalog);
}
