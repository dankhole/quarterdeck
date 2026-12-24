import type { RuntimeWorkdirTextSearchMatch } from "@/runtime/types";

export type TextMatchRange = NonNullable<RuntimeWorkdirTextSearchMatch["ranges"]>[number];

export function textMatchRanges(
	match: RuntimeWorkdirTextSearchMatch,
	query: string,
	isRegex: boolean,
	caseSensitive: boolean,
): readonly TextMatchRange[] {
	if (match.ranges) return match.ranges;
	if (!query) return [];
	const source = isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	try {
		return Array.from(match.content.matchAll(new RegExp(source, caseSensitive ? "g" : "gi"))).flatMap(
			({ index, 0: text }) => (text.length > 0 ? [{ start: index, end: index + text.length }] : []),
		);
	} catch {
		return [];
	}
}

function isWordChar(char: string): boolean {
	// Treat both UTF-16 surrogate halves as one unit when looking for a cut.
	const unit = char.charCodeAt(0);
	return (unit >= 0xd800 && unit <= 0xdfff) || /[\p{L}\p{N}\p{M}_$]/u.test(char);
}

function isWordBoundary(content: string, at: number): boolean {
	return at <= 0 || at >= content.length || !isWordChar(content[at - 1]!) || !isWordChar(content[at]!);
}

/** Prefer the original line start. Clip surrounding context only at complete word boundaries. */
export function textMatchSnippet(content: string, ranges: readonly TextMatchRange[], columns = 40) {
	const first = ranges[0];
	if (!first || content.length <= columns) return { content, ranges, omittedStart: false, omittedEnd: false };
	let start = 0;
	let end = Math.min(content.length, columns - 1); // trailing ellipsis
	if (first.end > end) {
		const before = Math.max(0, Math.floor((columns - 2 - (first.end - first.start)) / 2));
		// A match near the end needs only a leading ellipsis. Reuse the unused right-hand context on the left.
		start = Math.max(0, Math.min(first.start - before, content.length - columns + 1));
		while (start < first.start && !isWordBoundary(content, start)) start++;
		// If the query hits inside a single enormous identifier, omit the preceding fragment.
		while (start < first.start && /\s/u.test(content[start]!)) start++;
		const availableEnd = start + columns - (start > 0 ? 1 : 0);
		end = availableEnd >= content.length ? content.length : Math.max(first.end, availableEnd - 1);
	}
	while (end > first.end && (!isWordBoundary(content, end) || /\s/u.test(content[end - 1]!))) end--;
	// Keep the first occurrence, even if the CSS viewport must clip an unusually long match.
	return {
		content: content.slice(start, end),
		ranges: ranges
			.filter((range) => range.start >= start && range.end <= end)
			.map((range) => ({ start: range.start - start, end: range.end - start })),
		omittedStart: start > 0,
		omittedEnd: end < content.length,
	};
}
