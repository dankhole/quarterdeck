import { PI_THINKING_LEVELS, runtimePiOptionsSchema } from "@runtime-contract";
import { type ReactElement, useEffect, useState } from "react";

import { TASK_OPTION_GRID, TaskOptionSelector } from "@/components/task/task-option-selector";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimePiOptions } from "@/runtime/types";

type PiModelCatalog = Awaited<ReturnType<ReturnType<typeof getRuntimeTrpcClient>["runtime"]["piModels"]["query"]>>;

interface PiModelDiscovery {
	projectId: string;
	fresh: PiModelCatalog | "error" | null;
	cached: PiModelCatalog | null;
}

interface TaskPiOptionsProps {
	projectId: string | null;
	value: RuntimePiOptions | undefined;
	onValueChange: (value: RuntimePiOptions | undefined) => void;
	portalContainer?: HTMLElement | null;
}

export function TaskPiOptions({ projectId, value, onValueChange, portalContainer }: TaskPiOptionsProps): ReactElement {
	const [localPortalContainer, setLocalPortalContainer] = useState<HTMLDivElement | null>(null);
	const [discovery, setDiscovery] = useState<PiModelDiscovery | null>(null);
	useEffect(() => {
		if (projectId === null) {
			setDiscovery(null);
			return;
		}
		let active = true;
		setDiscovery({ projectId, fresh: null, cached: null });
		const update = (result: Partial<Pick<PiModelDiscovery, "fresh" | "cached">>) => {
			if (active)
				setDiscovery((current) => (current?.projectId === projectId ? { ...current, ...result } : current));
		};
		const refresh = async () => {
			try {
				update({ fresh: await getRuntimeTrpcClient(projectId).runtime.piModels.query() });
			} catch {
				update({ fresh: "error" });
			}
		};
		const loadCached = async () => {
			try {
				const cached = await getRuntimeTrpcClient(projectId).runtime.piModels.query({ cachedOnly: true });
				if (cached.usingCachedModels) update({ cached });
			} catch {
				// Cache lookup is optional; the refresh owns failure feedback.
			}
		};
		void refresh();
		void loadCached();
		return () => {
			active = false;
		};
	}, [projectId]);

	const current = discovery?.projectId === projectId ? discovery : null;
	const fresh = current?.fresh ?? null;
	const pending = projectId !== null && fresh === null;
	const catalog = fresh === "error" || fresh === null ? current?.cached : fresh;
	const models = catalog?.models ?? [];
	const findModel = (key: string) => models.find(({ provider, id }) => `${provider}/${id}` === key);
	const modelKey = value?.model ? `${value.model.provider}/${value.model.id}` : "";
	const selectedModel = findModel(modelKey);
	// Display inherited values only after this project's refresh. Never save the preview as an override.
	const defaults = fresh && fresh !== "error" && !fresh.usingCachedModels && !fresh.unavailableReason ? fresh : null;
	const defaultModel = defaults?.defaultModel;
	const defaultModelKey = defaultModel ? `${defaultModel.provider}/${defaultModel.id}` : undefined;
	const defaultThinking =
		defaults && value?.model ? selectedModel?.defaultThinkingLevel : defaults?.defaultThinkingLevel;
	// Keep existing explicit overrides selectable, but don't preview the same value twice.
	const modelPreview = defaultModelKey === modelKey ? undefined : defaultModelKey;
	const thinkingPreview = defaultThinking === value?.thinkingLevel ? undefined : defaultThinking;
	const modelThinkingLevels = selectedModel?.thinkingLevels;
	const thinkingLevels = modelThinkingLevels ?? PI_THINKING_LEVELS;
	const savedThinkingUnsupported =
		value?.thinkingLevel !== undefined && modelThinkingLevels?.includes(value.thinkingLevel) === false;
	const failure =
		fresh === "error"
			? "Model choices are unavailable."
			: fresh?.unavailableReason ||
				(fresh && (fresh.usingCachedModels || fresh.models.length === 0) ? "Model choices are unavailable." : null);
	const resolvedPortalContainer = portalContainer ?? localPortalContainer;
	return (
		<div ref={setLocalPortalContainer} className="space-y-2">
			<div className={TASK_OPTION_GRID}>
				<TaskOptionSelector
					label="Starting model"
					searchable
					value={modelKey}
					options={[
						{
							value: "",
							label: modelPreview ? `Default · ${modelPreview}` : "Pi default",
						},
						...models
							.map(({ provider, id }) => `${provider}/${id}`)
							.filter((key) => key !== modelPreview)
							.map((key) => ({ value: key, label: key })),
					]}
					onSelect={(selected) => {
						const model = findModel(selected);
						const thinkingLevel = value?.thinkingLevel;
						const next = {
							...(model ? { model: { provider: model.provider, id: model.id } } : {}),
							...(thinkingLevel && model?.thinkingLevels?.includes(thinkingLevel) !== false
								? { thinkingLevel }
								: {}),
						};
						onValueChange(Object.keys(next).length ? next : undefined);
					}}
					portalContainer={resolvedPortalContainer}
				/>
				<TaskOptionSelector
					label="Thinking level"
					value={value?.thinkingLevel ?? ""}
					options={[
						{ value: "", label: thinkingPreview ? `Default · ${thinkingPreview}` : "Pi default" },
						...thinkingLevels
							.filter((level) => level !== thinkingPreview)
							.map((level) => ({ value: level, label: level })),
					]}
					onSelect={(thinkingLevel) => {
						const next = runtimePiOptionsSchema.parse({
							...(value?.model ? { model: value.model } : {}),
							...(thinkingLevel ? { thinkingLevel } : {}),
						});
						onValueChange(Object.keys(next).length ? next : undefined);
					}}
					portalContainer={resolvedPortalContainer}
				/>
			</div>
			{savedThinkingUnsupported ? (
				<p role="status" className="kb-meta-text text-xs">
					This model doesn’t support the saved thinking level. Pi will use a supported level unless you choose one
					here.
				</p>
			) : null}
			{pending ? (
				<p role="status" className="kb-meta-text text-xs">
					{catalog ? "Updating Pi models…" : "Loading Pi models…"}
				</p>
			) : null}
			{failure ? (
				<p role="status" className="kb-meta-text text-xs">
					{failure}
					{catalog?.usingCachedModels ? " Showing last loaded models." : ""} You can still start with Pi default.
				</p>
			) : null}
		</div>
	);
}
