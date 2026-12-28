import {
	applyRuntimeProjectNotificationDelta,
	pruneRuntimeProjectNotificationStateMap,
	type RuntimeProjectNotificationState,
	type RuntimeProjectNotificationStateMap,
	seedRuntimeProjectNotificationStateMapFromProjectState,
	writeProjectBucket,
} from "@/runtime/runtime-notification-projects";
import type {
	RuntimeNotificationTaskCard,
	RuntimeProjectStateResponse,
	RuntimeProjectSummary,
	RuntimeStateStreamSnapshotMessage,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";

export interface RuntimeNotificationMemory {
	projects: RuntimeProjectNotificationStateMap;
	revisionsByProject: Record<string, number>;
}

export interface RuntimeNotificationDelta {
	projectId: string;
	notificationRevision: number;
	summaries: readonly RuntimeTaskSessionSummary[];
	cards?: readonly RuntimeNotificationTaskCard[];
	removedTaskIds?: readonly string[];
	replace?: boolean;
}

export function createRuntimeNotificationMemory(): RuntimeNotificationMemory {
	return {
		projects: {},
		revisionsByProject: {},
	};
}

/** Resets connection-local ordering without discarding the last visible projection. */
export function resetRuntimeNotificationOrdering(memory: RuntimeNotificationMemory): RuntimeNotificationMemory {
	if (Object.keys(memory.revisionsByProject).length === 0) {
		return memory;
	}
	return {
		...memory,
		revisionsByProject: {},
	};
}

/** A null update is a no-op; an absent bucket removes the project but retains its fence. */
function resolveNotificationUpdate(
	memory: RuntimeNotificationMemory,
	delta: RuntimeNotificationDelta,
	updateCards = true,
): { bucket: RuntimeProjectNotificationState | undefined } | null {
	const currentRevision = memory.revisionsByProject[delta.projectId] ?? 0;
	if (delta.notificationRevision < currentRevision) return null;
	const current = memory.projects[delta.projectId];
	const bucket = applyRuntimeProjectNotificationDelta(
		current,
		delta.summaries,
		delta.removedTaskIds ?? [],
		delta.cards,
		delta.replace,
		updateCards,
	);

	return bucket === current && delta.notificationRevision === currentRevision ? null : { bucket };
}

export function applyRuntimeNotificationDelta(
	memory: RuntimeNotificationMemory,
	delta: RuntimeNotificationDelta,
	{ updateCards = true }: { updateCards?: boolean } = {},
): RuntimeNotificationMemory {
	const update = resolveNotificationUpdate(memory, delta, updateCards);
	if (!update) return memory;
	return {
		projects: writeProjectBucket(memory.projects, delta.projectId, update.bucket),
		revisionsByProject: {
			...memory.revisionsByProject,
			[delta.projectId]: delta.notificationRevision,
		},
	};
}

/** Refreshes card metadata from an accepted board; live state applies do not seed sessions. */
export function seedRuntimeNotificationMemoryFromProjectState(
	memory: RuntimeNotificationMemory,
	projectId: string | null,
	projectState: RuntimeProjectStateResponse | null,
	{ seedSessions = true }: { seedSessions?: boolean } = {},
): RuntimeNotificationMemory {
	const projects = seedRuntimeProjectNotificationStateMapFromProjectState(
		memory.projects,
		projectId,
		projectState,
		seedSessions,
	);
	return projects === memory.projects ? memory : { ...memory, projects };
}

/** Replaces each project bucket using the snapshot's matching ordering fence. */
export function replaceRuntimeNotificationMemoryFromSnapshot(
	memory: RuntimeNotificationMemory,
	projects: readonly RuntimeProjectSummary[],
	summariesByProject: RuntimeStateStreamSnapshotMessage["notificationSummariesByProject"],
	revisionsByProject: RuntimeStateStreamSnapshotMessage["notificationRevisionsByProject"],
	cardsByProject: RuntimeStateStreamSnapshotMessage["notificationCardsByProject"],
): RuntimeNotificationMemory {
	// Resolve each independent bucket against its own fence. Copy the two
	// project-wide indexes once per snapshot, not once per accepted project.
	let buckets: Map<string, RuntimeProjectNotificationState> | undefined;
	let revisions: Map<string, number> | undefined;
	for (const { id } of projects) {
		const notificationRevision = revisionsByProject?.[id] ?? 0;
		const update = resolveNotificationUpdate(memory, {
			projectId: id,
			notificationRevision,
			summaries: summariesByProject?.[id] ?? [],
			cards: cardsByProject?.[id],
			replace: true,
		});
		if (!update) continue;
		revisions ??= new Map(Object.entries(memory.revisionsByProject));
		revisions.set(id, notificationRevision);
		if (update.bucket === memory.projects[id]) continue;
		buckets ??= new Map(Object.entries(memory.projects));
		if (update.bucket) buckets.set(id, update.bucket);
		else buckets.delete(id);
	}
	if (!revisions) return memory;
	return {
		projects: buckets ? Object.fromEntries(buckets) : memory.projects,
		revisionsByProject: Object.fromEntries(revisions),
	};
}

export function pruneRuntimeNotificationMemory(
	memory: RuntimeNotificationMemory,
	projects: readonly RuntimeProjectSummary[],
): RuntimeNotificationMemory {
	const projectIds = new Set(projects.map((project) => project.id));
	return {
		projects: pruneRuntimeProjectNotificationStateMap(memory.projects, projects),
		revisionsByProject: Object.fromEntries(
			Object.entries(memory.revisionsByProject).filter(([projectId]) => projectIds.has(projectId)),
		),
	};
}
