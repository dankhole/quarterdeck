// @vitest-environment node

import { expect, it } from "vitest";
import { formatRelativeTime } from "@/utils/relative-time";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const now = Date.parse("2026-07-06T12:00:00.000Z");

it.each([
	[-minute, "just now", "<1m"],
	[minute - 1, "just now", "<1m"],
	[minute, "1m ago", "1m"],
	[hour - 1, "59m ago", "59m"],
	[hour, "1h ago", "1h"],
	[day - 1, "23h ago", "23h"],
	[day, "1d ago", "1d"],
	[30 * day - 1, "29d ago", "29d"],
	[30 * day, "1mo ago", "1mo"],
	[360 * day - 1, "11mo ago", "11mo"],
	[360 * day, "1y ago", "1y"],
])("formats %d milliseconds of elapsed time", (elapsed, ago, duration) => {
	const start = now - elapsed;
	expect(formatRelativeTime(new Date(start).toISOString(), { now })).toBe(ago);
	expect(formatRelativeTime(start, { now, style: "duration" })).toBe(duration);
});
