import { trimGeneratedTranscriptEcho } from "./transcript-echo";

const MAX_TITLE_LENGTH = 80;
const TITLE_PREFIX =
	/^(?:[>{]|\[\s*["{[]|`{3}|#{1,6}\s|\*\*|~~|[-+*$]\s|\d+[.)]\s|(?:title|answer|option \d+|(?:el\s+)?t[ií]tulo|(?:voici\s+le\s+)?titre|titel|titolo|タイトル|标题|標題|제목|заголовок)\s*[:：])/iu;
const ASSISTANT_PROSE =
	/(?:^(?:here(?:['’]s| is)\s|the title (?:is|would be)\b|(?:sure|okay|certainly|of course)(?:[,:!]|\s+[-—])|i(?: (?:can(?:not|['’]t)|need|would need|am sorry)|['’]m sorry)\b|(?:could|would|can) you\b|please (?:provide|clarify)\b)|[.!?]\s+(?:let me know|would you like|do you want|shall i|this title)\b)/iu;
const TITLE_WRAPPERS = [
	['"', '"'],
	["“", "”"],
	["'", "'"],
	["‘", "’"],
	["**", "**"],
] as const;
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/u;
const TRAILING_PUNCTUATION = /[.!:;,。！：；，]+$/u;
const HAS_TEXT = /[\p{L}\p{N}]/u;
const INLINE_ARTIFACT = /`|\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+/iu;

export function normalizeGeneratedTitle(raw: string): string | null {
	const title = trimGeneratedTranscriptEcho(raw);
	if (!title) return null;

	const firstLine = raw.trim().split(LINE_BREAK, 1)[0] ?? "";
	// Only a recognized transcript echo may follow the first line. Don't flatten explanations or lists.
	if (title !== trimGeneratedTranscriptEcho(firstLine) || /\p{Cc}/u.test(firstLine)) return null;

	const wrapper = TITLE_WRAPPERS.find(([start, end]) => title.startsWith(start) && title.endsWith(end));
	const unwrapped = wrapper ? title.slice(wrapper[0].length, -wrapper[1].length) : title;
	const candidate = unwrapped
		.trim()
		.replace(/(?<!`)`([^`]+)`(?!`)/gu, "$1")
		.replace(TRAILING_PUNCTUATION, "")
		.trim();
	if (
		candidate.length > MAX_TITLE_LENGTH ||
		!HAS_TEXT.test(candidate) ||
		TITLE_PREFIX.test(candidate) ||
		INLINE_ARTIFACT.test(candidate) ||
		ASSISTANT_PROSE.test(candidate) ||
		/[?？]$/u.test(candidate)
	) {
		return null;
	}
	return candidate;
}

const REQUEST_OPENER =
	/^(?:(?:hi|hello|hey)(?: (?:there|team|folks))?(?:[,!.]+\s*|\s+(?=(?:can|could|would|please)\b)|$)|(?:please|(?:can|could|would) you|i(?:['’]d) like (?:you )?to|i (?:want|need) (?:you )?to)[,:]?\s+)+/iu;
const EMPTY_SUBJECT =
	/^(?:please|thank you|thanks|yes(?: please)?|ok|okay|sure|sounds good|go ahead|do (?:it|that)|see (?:above|below)|(?:here (?:is|are) the )?(?:logs?|code|output|stack trace)(?: below)?|i['’]m (?:seeing|getting) (?:this|the following) error|(?:i['’]m|my name is) \p{L}+|read (?:AGENTS|CLAUDE)\.md first)$/iu;
const LOG_LINE =
	/^(?:\d{4}-\d\d-\d\d[T ]\d|\[(?:trace|debug|info|warn|warning|error|fatal)\]|(?:trace|debug|info|warn|warning|error|fatal)\s*[:[]|(?:\w*Error|Caused by):|Traceback \(|at \S.*:\d+:\d+\)?$)/iu;
const CODE_LINE =
	/^(?:[>{$]\s|[{}][,;]?\s*$|\{\s*"|"[^"\n]+":\s|(?:const|let|var)\s+\S+\s*=|(?:export\s+)?(?:async\s+)?function\s+\w+\s*\(|(?:import|export)\s+.+\s+from\s+['"])/u;
const SENTENCE_BOUNDARY = /(?<=[.!?])\s+|(?<=[。！？])\s*/u;
const TICKET_HEADING = /^(?<ticket>[A-Z][A-Z0-9]+-\d+|#\d+)(?:\s*[:–—]\s*|\s+-\s+|[.!?]?\s*$)/u;
const DANGLING_CONNECTOR = /(?:\s+(?:a|an|and|as|at|by|for|from|in|into|of|on|or|the|to|using|with|without))+$/iu;

function boundFallbackPhrase(phrase: string, incomplete: boolean): string | null {
	let title = phrase.replace(/[.!?:;,。！？：；，]+$/u, "").trim();
	if (title.length > MAX_TITLE_LENGTH) {
		const boundary = title.lastIndexOf(" ", MAX_TITLE_LENGTH);
		if (boundary < 0) return null;
		title = title
			.slice(0, boundary)
			.replace(/[,:;–—-]+$/u, "")
			.trimEnd();
		incomplete = true;
	}
	if (incomplete) title = title.replace(DANGLING_CONNECTOR, "");
	return HAS_TEXT.test(title) && !EMPTY_SUBJECT.test(title) ? title : null;
}

/** Take a readable phrase from the request without guessing its subject or rewriting identifiers. */
export function createFallbackTaskTitle(prompt: string): string | null {
	let fence: string | null = null;
	let ticketReference: string | null = null;
	for (const rawLine of prompt.split(LINE_BREAK)) {
		const line = rawLine.trim();
		const marker = line.match(/^(?:`{3,}|~{3,})/u)?.[0];
		if (marker) {
			if (!fence) fence = marker;
			else if (fence[0] === marker[0] && marker.length >= fence.length) fence = null;
			continue;
		}
		if (fence || !line || LOG_LINE.test(line) || CODE_LINE.test(line) || /^`[^`]+`$/u.test(line)) continue;

		const source = line
			.replace(/^(?:#{1,6}|[-*+]|\d+[.)])\s+/u, "")
			.replace(/\[([^\]]+)\]\((?:https?:\/\/|www\.)[^\s)]+\)/giu, "$1")
			.replace(/`([\p{L}\p{N}_.$/-]+(?:\(\))?)`/gu, "$1")
			.replace(/\s+/gu, " ");
		for (const sentence of source.split(SENTENCE_BOUNDARY)) {
			let phrase = sentence.trim().replace(REQUEST_OPENER, "");
			const heading = phrase.match(TICKET_HEADING);
			if (heading?.groups?.ticket) {
				ticketReference ??= boundFallbackPhrase(heading.groups.ticket, false);
				phrase = phrase.slice(heading[0].length);
			}
			// Do not make a URL or an inline command into title text, or silently join the words around it.
			const artifact = phrase.search(INLINE_ARTIFACT);
			const title = boundFallbackPhrase(artifact < 0 ? phrase : phrase.slice(0, artifact).trimEnd(), artifact >= 0);
			if (title) return title;
		}
	}
	return ticketReference;
}
