import type {
	RuntimeJiraStatusEntry,
	RuntimePullRequestStatusEntry,
	RuntimeTaskIntegrationStatusRequest,
	RuntimeTaskIntegrationStatusResponse,
} from "@runtime-contract";
import type { BoardCard, BoardColumn } from "@/types";
import { formatLastChecked, isIntegrationStatusExpired } from "@/utils/integration-status-presentation";

export type TaskIntegrationLinkTarget = RuntimeTaskIntegrationStatusRequest["tasks"][number];
export type TaskIntegrationLinks = Pick<BoardCard, "id" | "pullRequestLink" | "jiraLink">;

export function taskIntegrationStatusKey(taskId: string, linkId: string): string {
	return JSON.stringify([taskId, linkId]);
}

export function getTaskIntegrationTargets(columns: readonly BoardColumn[]): TaskIntegrationLinkTarget[] {
	return columns
		.flatMap(({ id, cards }) => {
			if (id !== "in_progress" && id !== "review") return [];
			return cards.flatMap((card) => {
				const pullRequestLinkId = card.pullRequestLink?.linkId ?? null;
				const jiraLinkId = card.jiraLink?.linkId ?? null;
				return pullRequestLinkId || jiraLinkId ? [{ taskId: card.id, pullRequestLinkId, jiraLinkId }] : [];
			});
		})
		.sort((a, b) => a.taskId.localeCompare(b.taskId));
}

type IntegrationEntry = RuntimePullRequestStatusEntry | RuntimeJiraStatusEntry;
type LinkField = "pullRequestLinkId" | "jiraLinkId";

export interface ObservedIntegrationStatus<Entry> {
	entry?: Entry;
	transportFailed?: boolean;
	observationFailed?: boolean;
	now: number;
}

interface TimedStatus<Entry> {
	view: ObservedIntegrationStatus<Entry>;
	/** Reject late polls that would overwrite a more recent refresh. */
	observedAt: number;
	entryJson?: string;
}

function sameDisplayTime(entry: IntegrationEntry | undefined, previous: number, next: number): boolean {
	const checkedAt = entry?.lastAttempt?.at ?? entry?.lastSuccess?.fetchedAt;
	const fetchedAt = entry?.lastSuccess?.fetchedAt;
	return (
		(checkedAt === undefined || formatLastChecked(checkedAt, previous) === formatLastChecked(checkedAt, next)) &&
		(fetchedAt === undefined ||
			isIntegrationStatusExpired(fetchedAt, previous) === isIntegrationStatusExpired(fetchedAt, next))
	);
}

/** A per-link view store, not a second status authority. Runtime payloads and visible age are the only projections. */
export class IntegrationLinkStatusStore<Entry extends IntegrationEntry> {
	private records = new Map<string, TimedStatus<Entry>>();
	private listeners = new Map<string, Set<() => void>>();

	get(key: string): ObservedIntegrationStatus<Entry> | undefined {
		return this.records.get(key)?.view;
	}

	subscribe(key: string, listener: () => void): () => void {
		const listeners = this.listeners.get(key) ?? new Set();
		listeners.add(listener);
		this.listeners.set(key, listeners);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) this.listeners.delete(key);
		};
	}

	project(
		linkField: LinkField,
		targets: readonly TaskIntegrationLinkTarget[],
		requested: readonly TaskIntegrationLinkTarget[],
		entries: readonly Entry[] | undefined,
		observationFailed: boolean,
		observedAt: number,
		now: number,
	): void {
		const changes = new Set<string>();
		const live = new Map(
			targets.flatMap((target) => {
				const id = target[linkField];
				return id ? [[taskIntegrationStatusKey(target.taskId, id), target] as const] : [];
			}),
		);
		const requestedKeys = new Set(
			requested.flatMap((target) => {
				const id = target[linkField];
				return id ? [taskIntegrationStatusKey(target.taskId, id)] : [];
			}),
		);
		const byTask = new Map(entries?.map((entry) => [entry.taskId, entry]));
		for (const key of this.records.keys()) {
			if (live.has(key)) continue;
			this.records.delete(key);
			changes.add(key);
		}
		for (const [key, target] of live) {
			const previous = this.records.get(key);
			let current = previous;
			const acceptsResponse = !previous || observedAt >= previous.observedAt;
			const entry = byTask.get(target.taskId);
			if (acceptsResponse && observationFailed && previous) {
				current = { ...previous, view: { ...previous.view, observationFailed: true }, observedAt };
			} else if (acceptsResponse && !observationFailed && requestedKeys.has(key)) {
				if (entry && entry.linkId === target[linkField]) {
					current = { view: { entry, now }, observedAt, entryJson: JSON.stringify(entry) };
				} else if (!entries) {
					current = { ...previous, view: { ...previous?.view, transportFailed: true, now }, observedAt };
				}
			}
			if (!current) continue;
			const { view } = current;
			const unchanged =
				previous &&
				current.entryJson === previous.entryJson &&
				view.transportFailed === previous.view.transportFailed &&
				view.observationFailed === previous.view.observationFailed &&
				sameDisplayTime(view.entry, previous.view.now, now);
			this.records.set(key, { ...current, view: unchanged ? previous.view : { ...view, now } });
			if (!unchanged) changes.add(key);
		}
		for (const key of changes) for (const listener of this.listeners.get(key) ?? []) listener();
	}
}

export class TaskIntegrationStatusStore {
	readonly pullRequests = new IntegrationLinkStatusStore<RuntimePullRequestStatusEntry>();
	readonly jiraIssues = new IntegrationLinkStatusStore<RuntimeJiraStatusEntry>();

	record(
		targets: readonly TaskIntegrationLinkTarget[],
		requested: readonly TaskIntegrationLinkTarget[],
		response: RuntimeTaskIntegrationStatusResponse | undefined,
		startedAt: number,
		now: number,
	): void {
		const observedAt = response?.serverTime ?? startedAt;
		const failed = response?.observationFailed === true;
		this.pullRequests.project(
			"pullRequestLinkId",
			targets,
			requested,
			response?.pullRequests,
			failed,
			observedAt,
			now,
		);
		this.jiraIssues.project("jiraLinkId", targets, requested, response?.jiraIssues, failed, observedAt, now);
	}
}
