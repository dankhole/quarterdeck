import { PI_THINKING_LEVELS, runtimePiOptionsSchema } from "@runtime-contract";
import { type ReactElement, useEffect, useState } from "react";

import { TaskOptionSelector } from "@/components/task/task-option-selector";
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
	const failure =
		fresh === "error"
			? "Model choices are unavailable."
			: fresh?.unavailableReason ||
				(fresh && (fresh.usingCachedModels || fresh.models.length === 0) ? "Model choices are unavailable." : null);
	const resolvedPortalContainer = portalContainer ?? localPortalContainer;
	return (
		<div ref={setLocalPortalContainer} className="space-y-2">
			<div className="grid grid-cols-2 gap-2">
				<TaskOptionSelector
					label="Starting model"
					searchable
					value={value?.model ? `${value.model.provider}/${value.model.id}` : ""}
					options={[
						{ value: "", label: "Pi default" },
						...models.map((model) => ({
							value: `${model.provider}/${model.id}`,
							label: `${model.provider}/${model.id}`,
						})),
					]}
					onSelect={(selected) => {
						const model = models.find((model) => `${model.provider}/${model.id}` === selected);
						const next = {
							...(model ? { model } : {}),
							...(value?.thinkingLevel ? { thinkingLevel: value.thinkingLevel } : {}),
						};
						onValueChange(Object.keys(next).length ? next : undefined);
					}}
					portalContainer={resolvedPortalContainer}
				/>
				<TaskOptionSelector
					label="Thinking level"
					value={value?.thinkingLevel ?? ""}
					options={[
						{ value: "", label: "Pi default" },
						...PI_THINKING_LEVELS.map((level) => ({ value: level, label: level })),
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
			{pending ? (
				<p role="status" className="text-[11px] text-text-secondary">
					{catalog ? "Updating Pi models…" : "Loading Pi models…"}
				</p>
			) : null}
			{failure ? (
				<p role="status" className="text-[11px] text-text-secondary">
					{failure}
					{catalog?.usingCachedModels ? " Showing last loaded models." : ""} You can still start with Pi default.
				</p>
			) : null}
		</div>
	);
}
