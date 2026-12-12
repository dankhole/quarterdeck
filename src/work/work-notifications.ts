import { createHash } from "node:crypto";
import type { RuntimeWorkNotification } from "../core/api/notification-presentation.js";
import type { WorkItem, WorkListItemsResponse, WorkProfileSettings } from "../core/api/work.js";
import { calendarIsCurrent, type WorkObservationChange } from "./work-items.js";
import { inQuietHours } from "./work-scheduler.js";
import type { WorkProfileFiles } from "./work-store.js";

const MAX_EVENT_AGE_MS = 10 * 60_000;
type Notification = NonNullable<WorkListItemsResponse["notifications"]>[number];
export type PublishWorkNotification = (event: RuntimeWorkNotification) => void;

export function recentWorkNotifications(data: WorkProfileFiles, profile: WorkProfileSettings, now: number) {
	return !profile.notifications.desktop || profile.paused || inQuietHours(profile, now)
		? []
		: data.cursors.notifications.filter(
				({ at, kind }) => now - at < MAX_EVENT_AGE_MS && profile.notifications.kinds.includes(kind),
			);
}

export function recordWorkNotification(
	data: WorkProfileFiles,
	profile: WorkProfileSettings,
	item: WorkItem,
	kind: Notification["kind"],
	eventVersion: string,
	now: number,
) {
	if (
		!profile.notifications.desktop ||
		profile.paused ||
		!profile.notifications.kinds.includes(kind) ||
		inQuietHours(profile, now) ||
		item.sourceClosed ||
		["done", "hidden", "snoozed"].includes(item.state)
	)
		return;
	const eventId = createHash("sha256").update(`${profile.id}:${item.id}:${kind}:${eventVersion}`).digest("hex");
	if (data.cursors.notifications.some((entry) => entry.eventId === eventId)) return;
	data.cursors.notifications = [
		...recentWorkNotifications(data, profile, now),
		{ eventId, itemId: item.id, kind, title: item.title.slice(0, 300), at: now },
	].slice(-100);
	return { eventId, kind, target: { profileId: profile.id, itemId: item.id } } satisfies RuntimeWorkNotification;
}

export function recordWorkObservationNotifications(
	data: WorkProfileFiles,
	profile: WorkProfileSettings,
	changes: WorkObservationChange[],
	now: number,
): RuntimeWorkNotification[] {
	const notifications: RuntimeWorkNotification[] = [];
	for (const { item, previous } of changes) {
		if (!item.unread || item.state !== "needs_you") continue;
		const attention = item.attentionVersion ?? item.sourceVersion;
		const facet = item.facet;
		if (item.kind === "meeting" && facet.source === "outlook" && facet.entity === "event" && facet.start !== null) {
			if (!calendarIsCurrent(data, profile, now)) continue;
			if (
				previous?.state === "needs_you" &&
				previous.facet.source === "outlook" &&
				previous.facet.start === facet.start
			)
				continue;
			const event = recordWorkNotification(data, profile, item, "meeting_soon", String(facet.start), now);
			if (event) notifications.push(event);
			continue;
		}
		if (previous && (previous.attentionVersion ?? previous.sourceVersion) === attention) continue;
		const kind =
			facet.source === "slack" && ["slack_dm", "slack_mention"].includes(item.kind)
				? "direct_ask"
				: item.kind === "pr_review_requested"
					? "review_requested"
					: facet.source === "pull_request" && facet.queues.includes("mine") && facet.blockers.length
						? "pr_blocked"
						: item.kind === "incident_assigned"
							? "incident_assigned"
							: item.kind === "monitor_alert"
								? "monitor_alert"
								: facet.source === "jenkins" && ["FAILURE", "UNSTABLE"].includes(facet.result)
									? "build_failed"
									: null;
		if (!kind) continue;
		const event = recordWorkNotification(data, profile, item, kind, attention, now);
		if (event) notifications.push(event);
	}
	return notifications;
}
