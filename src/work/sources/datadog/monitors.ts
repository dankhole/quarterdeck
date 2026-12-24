import { createHash } from "node:crypto";
import { z } from "zod";
import type { WorkDatadogFacet, WorkWatch } from "../../../core/api/work.js";
import type { WorkSourceObservation } from "../../types.js";

type Watch = WorkWatch["datadog"];
type MonitorState = WorkDatadogFacet["state"];
export const DATADOG_PAGE_SIZE = 20;
const GROUP_LIMIT = 50;
const GROUP_HISTORY_LIMIT = 200;
const idSchema = z.int().positive();
const prioritySchema = z.int().min(1).max(5);
const stateSchema = z.enum(["Alert", "Warn", "No Data", "OK", "Unknown"]);
// No Data and Warn are both noncritical alert states. An unknown state is not evidence of severity.
const severity: Record<MonitorState, number | null> = { OK: 0, Warn: 1, "No Data": 1, Alert: 2, Unknown: null };
const rowSchema = z.object({ id: idSchema, muted: z.boolean().nullish(), last_triggered_ts: z.number().nullish() });

export const searchPageSchema = z.object({
	monitors: z.array(rowSchema).max(DATADOG_PAGE_SIZE),
	metadata: z.object({ page: z.int().nonnegative(), page_count: z.int().nonnegative() }),
});
export type SearchMonitor = z.infer<typeof rowSchema>;

export const monitorSchema = z.object({
	id: idSchema,
	name: z.string(),
	type: z.string(),
	overall_state: z.string(),
	priority: z.number().nullish(),
	tags: z.array(z.string()).nullish(),
	message: z.string().nullish(),
	query: z.string().nullish(),
	modified: z.string().nullish(),
	overall_state_modified: z.string().nullish(),
	last_triggered_ts: z.number().nullish(),
	options: z.object({ silenced: z.record(z.string(), z.number().nullable()).nullish() }).nullish(),
	state: z
		.object({
			groups: z
				.record(
					z.string(),
					z.object({ status: z.string(), name: z.string().nullish(), last_triggered_ts: z.number().nullish() }),
				)
				.nullish(),
		})
		.nullish(),
});
export type Monitor = z.infer<typeof monitorSchema>;

export const monitorAttentionSchema = z.object({
	state: stateSchema,
	// Older cursors have no priority-band baseline. Learn it without re-alerting on the first read.
	needsYou: z.boolean().optional(),
	groups: z.array(z.string()).max(GROUP_HISTORY_LIMIT),
	groupCount: z.int().nonnegative(),
	version: z.string().max(128),
});
export type MonitorAttention = z.infer<typeof monitorAttentionSchema>;

export function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function searchQuery(watch: Watch): string | null {
	if (watch.states.length === 0) return null;
	const clause = (terms: string[]) => (terms.length > 1 ? `(${terms.join(" OR ")})` : terms[0]);
	const status = clause(
		[...new Set(watch.states)].map((state) => `status:${state === "No Data" ? '"No Data"' : state}`),
	);
	const tags = clause(
		[...new Set(watch.monitorTags.map((tag) => tag.trim()).filter(Boolean))].map(
			(tag) => `tag:${JSON.stringify(tag)}`,
		),
	);
	const query = watch.query?.trim();
	return [status, tags, query ? `(${query})` : null].filter(Boolean).join(" AND ");
}

function stateOf(value: string): MonitorState {
	switch (value.toLowerCase().trim().replaceAll("_", " ")) {
		case "alert":
			return "Alert";
		case "warning":
		case "warn":
			return "Warn";
		case "no data":
			return "No Data";
		case "ok":
			return "OK";
		default:
			return "Unknown";
	}
}

function isAlerting(state: MonitorState): state is Watch["states"][number] {
	return state === "Alert" || state === "Warn" || state === "No Data";
}

export function monitorSourceKey(id: number): string {
	return `datadog:monitor:${id}`;
}

export function monitorId(sourceKey: string): number | null {
	const match = /^datadog:monitor:([1-9]\d*)$/.exec(sourceKey);
	return match ? (idSchema.safeParse(Number(match[1])).data ?? null) : null;
}

function secondsMs(value: number | null | undefined): number {
	return value && value > 0 && value <= 8.64e12 ? value * 1000 : 0;
}

function timestamp(value: string | null | undefined): number {
	const parsed = value ? Date.parse(value) : 0;
	return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

export function readMonitor(monitor: Monitor, watch: Watch, now: number, withGroups: boolean, row?: SearchMonitor) {
	const state = stateOf(monitor.overall_state);
	const priority = prioritySchema.safeParse(monitor.priority).data ?? null;
	const needsYou =
		isAlerting(state) &&
		(priority === null
			? watch.unprioritized === "needs_you"
			: watch.needsYouMaxPriority === null || priority <= watch.needsYouMaxPriority);
	const silenced = monitor.options?.silenced?.["*"];
	const muted = row?.muted ?? (silenced === null || secondsMs(silenced) > now);
	const groupIds: string[] = [];
	const groups: WorkDatadogFacet["groups"] = [];
	let groupCount = 0;
	const monitorTriggeredAt = Math.max(secondsMs(row?.last_triggered_ts), secondsMs(monitor.last_triggered_ts));
	let lastTriggeredAt = monitorTriggeredAt;
	const sourceGroups = monitor.state?.groups ?? {};
	if (isAlerting(state)) {
		for (const key of Object.keys(sourceGroups).sort()) {
			const group = sourceGroups[key];
			const status = stateOf(group.status);
			if (!isAlerting(status)) continue;
			groupCount++;
			if (groupIds.length < GROUP_HISTORY_LIMIT) groupIds.push(digest(key));
			if (groups.length < GROUP_LIMIT) groups.push({ name: (group.name || key).slice(0, 500), status });
			lastTriggeredAt = Math.max(lastTriggeredAt, secondsMs(group.last_triggered_ts));
		}
	}
	return {
		state,
		priority,
		needsYou,
		muted,
		groups,
		groupHistory: withGroups || state === "OK" ? { groups: groupIds, groupCount } : null,
		lastTriggeredAt: lastTriggeredAt || null,
		updatedAt: Math.max(monitorTriggeredAt, timestamp(monitor.overall_state_modified), timestamp(monitor.modified)),
	};
}

type MonitorRead = ReturnType<typeof readMonitor>;

export function advanceAttention(
	monitor: MonitorRead,
	previous: MonitorAttention | undefined,
	now: number,
): MonitorAttention {
	if (monitor.state === "Unknown" && previous) return previous;
	const { groups, groupCount } = monitor.groupHistory ?? previous ?? { groups: [], groupCount: 0 };
	const oldGroups = new Set(previous?.groups);
	// With a truncated history, a newly visible group might have already been alerting beyond the cap.
	const hasNewGroup =
		previous &&
		(groupCount > previous.groupCount ||
			(previous.groupCount === oldGroups.size && groups.some((group) => !oldGroups.has(group))));
	const priorSeverity = previous ? severity[previous.state] : null;
	const currentSeverity = severity[monitor.state];
	const worsened = priorSeverity !== null && currentSeverity !== null && currentSeverity > priorSeverity;
	const enteredNeedsYou = previous?.needsYou === false && monitor.needsYou;
	return {
		state: monitor.state,
		needsYou: monitor.needsYou,
		groups,
		groupCount,
		// Keep the attention version when severity improves or groups stop alerting.
		version:
			previous && !worsened && !enteredNeedsYou && !hasNewGroup
				? previous.version
				: digest([previous?.version ?? now, monitor.state, monitor.needsYou, groups, groupCount]),
	};
}

export function toMonitorObservation(
	webBase: string,
	monitor: Monitor,
	reading: MonitorRead,
	attentionVersion: string,
): WorkSourceObservation {
	const { state, priority, needsYou, muted, groups, lastTriggeredAt, updatedAt } = reading;
	const sourceClosed = state === "OK";
	const title = monitor.name.trim().slice(0, 500) || `Monitor ${monitor.id}`;
	const facet: WorkDatadogFacet = {
		source: "datadog",
		monitorId: monitor.id,
		monitorName: title,
		monitorType: monitor.type.slice(0, 120),
		state,
		priority,
		tags: monitor.tags?.slice(0, 100).map((tag) => tag.slice(0, 200)) ?? [],
		groups,
		lastTriggeredAt,
		muted,
	};
	// The message is inert text, including any @mentions. Keep room for the query even if the message is lengthy.
	const body =
		[
			monitor.message?.trim().slice(0, 11_000),
			monitor.query?.trim() && `Query: ${monitor.query.trim().slice(0, 4_000)}`,
		]
			.filter(Boolean)
			.join("\n\n") || null;
	return {
		source: "datadog",
		sourceKey: monitorSourceKey(monitor.id),
		kind: "monitor_alert",
		title,
		reason: sourceClosed
			? "The Datadog monitor recovered."
			: `Watched monitor: ${state}${priority === null ? "" : ` (P${priority})`}.`,
		url: `${webBase}/monitors/${monitor.id}`,
		suggestedState: needsYou ? "needs_you" : "watching",
		// Group status and evaluation timestamps are display data, not new monitor content. New
		// alerting groups still change the version through attentionVersion.
		sourceVersion: digest([
			title,
			facet.monitorType,
			state,
			priority,
			[...facet.tags].sort(),
			muted,
			body,
			attentionVersion,
		]),
		attentionVersion,
		sourceUpdatedAt: updatedAt,
		messages: [],
		body,
		facet,
		groupKeys: [],
		ownGroupKey: null,
		changeNote: sourceClosed ? "The monitor is back to OK." : null,
		sourceClosed,
		ruleSubjects: { people: [], bots: [], channels: [], repository: null, author: null },
	};
}
