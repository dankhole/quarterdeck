import type { RuntimePiCatalogModel, RuntimePiModelsResponse } from "../core/api/pi-models.js";
import { PiModelDiscoveryError } from "./pi-model-discovery-error.js";

const MAX_CACHED_PROJECTS = 16;

/** Runtime-local fallback only. Every normal request refreshes or joins an in-flight refresh. */
export class PiModelCatalogCache {
	private readonly lastSuccessful = new Map<string, RuntimePiCatalogModel[]>();
	private readonly pending = new Map<string, Promise<RuntimePiModelsResponse>>();

	read(key: string): RuntimePiModelsResponse {
		const models = this.lastSuccessful.get(key);
		return models ? { models, usingCachedModels: true } : { models: [] };
	}

	refresh(
		key: string,
		load: () => Promise<RuntimePiModelsResponse>,
		onFailure: (
			category: PiModelDiscoveryError["reason"] | "unknown",
			durationMs: number,
			usedCachedModels: boolean,
			stage?: PiModelDiscoveryError["stage"],
		) => void,
	): Promise<RuntimePiModelsResponse> {
		const pending = this.pending.get(key);
		if (pending) return pending;

		const started = performance.now();
		const request = Promise.resolve()
			.then(load)
			.then((catalog) => {
				this.lastSuccessful.delete(key);
				// Settings-derived defaults are only valid for the successful, fresh lookup.
				this.lastSuccessful.set(
					key,
					catalog.models.map(({ defaultThinkingLevel: _defaultThinkingLevel, ...model }) => model),
				);
				if (this.lastSuccessful.size > MAX_CACHED_PROJECTS) {
					const oldest = this.lastSuccessful.keys().next();
					if (!oldest.done) this.lastSuccessful.delete(oldest.value);
				}
				return catalog;
			})
			.catch((error: unknown) => {
				const known = error instanceof PiModelDiscoveryError;
				const fallback = this.read(key);
				onFailure(
					known ? error.reason : "unknown",
					performance.now() - started,
					fallback.usingCachedModels === true,
					known ? error.stage : undefined,
				);
				return { ...fallback, unavailableReason: known ? error.message : "Quarterdeck could not load Pi models." };
			})
			.finally(() => this.pending.delete(key));
		this.pending.set(key, request);
		return request;
	}
}
