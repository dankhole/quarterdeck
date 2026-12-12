import { z } from "zod";

export const workNotificationKindSchema = z.enum([
	"pr_blocked",
	"direct_ask",
	"review_requested",
	"review_ready",
	"incident_assigned",
	"monitor_alert",
	"build_failed",
	"meeting_soon",
]);
export type WorkNotificationKind = z.infer<typeof workNotificationKindSchema>;

const id = z.string().trim().min(1).max(128);
export const workNotificationTargetSchema = z.strictObject({ profileId: id, itemId: id });
export type WorkNotificationTarget = z.infer<typeof workNotificationTargetSchema>;
