import { z } from "zod";
import { mailEvidenceSchema, mailProgressSchema } from "./mail-sync.js";
import { nextLinkSchema } from "./pages.js";

export const MAX_TRACKED_KEYS = 3000;
const DAY_MS = 86_400_000;
const time = z.number().nonnegative();
const sourceKey = z.string().max(512);
const eventEnds = z.array(z.tuple([sourceKey, time])).max(MAX_TRACKED_KEYS);
const calendarProgress = z.object({
	from: time,
	next: nextLinkSchema.nullable(),
	ends: eventEnds,
});
const cursorSchema = z.object({
	identity: z.string(),
	knownEventEnds: eventEnds,
	knownMail: mailEvidenceSchema.default([]),
	pending: z
		.object({
			settings: z.string(),
			startedAt: time,
			mail: mailProgressSchema.nullable(),
			calendar: calendarProgress.nullable(),
		})
		.nullable(),
});

export type OutlookCursor = z.infer<typeof cursorSchema>;

export function readOutlookCursor(value: unknown, identity: string, settings: string, now: number): OutlookCursor {
	const cursor = cursorSchema.safeParse(value).data;
	if (!cursor || cursor.identity !== identity) return { identity, knownEventEnds: [], knownMail: [], pending: null };
	if (cursor.pending?.settings !== settings || now - cursor.pending.startedAt > DAY_MS) cursor.pending = null;
	return cursor;
}
