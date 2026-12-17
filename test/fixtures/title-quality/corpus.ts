import type { ConversationEntry, ConversationMessageEntry } from "../../../src/conversation/contracts";

type TitleQualityCase = {
	id: string;
	board: string;
	prompt: string;
	intent: string;
	avoid: string;
	retain?: readonly string[];
	omit?: readonly string[];
} & (
	| { mode: "initial" }
	| {
			mode: "followup";
			currentTitle: string;
			churn: "keep" | "revise";
			entries: readonly ConversationEntry[];
			finalMessage?: string;
	  }
);

function turns(...messages: [ConversationMessageEntry["role"], string][]): ConversationMessageEntry[] {
	return messages.map(([role, text], index) => ({ type: "message", id: `turn-${index}`, role, text }));
}

const buildLog = "[fixture] docs-font bundle regenerated in 143 ms; cache miss; no user-facing change\n".repeat(160);
const progressLog = "[fixture] catalog schema check: 45 rows inspected; no errors\n".repeat(200);

// All cards, conversations, and output below were written for this fixture.
export const titleQualityCorpus: readonly TitleQualityCase[] = [
	{
		id: "S1",
		board: "Search",
		mode: "initial",
		prompt:
			"Start by opening the product search page and reading its snapshot tests. I want shoppers to recover when a search returns no results: explain the empty state, suggest removing filters, and keep their query visible. Don't change how results rank.",
		intent: "Experience of recovering from zero search results, including filter recovery.",
		avoid: "Snapshot tests, ranking, or a title that could describe any search UX card.",
	},
	{
		id: "S2",
		board: "Search",
		mode: "followup",
		currentTitle: "Search Sort Dropdown",
		churn: "revise",
		prompt: "Check whether the search sort dropdown is why refurbished items appear first.",
		entries: turns(
			["user", "Check whether the search sort dropdown is why refurbished items appear first."],
			[
				"assistant",
				"The dropdown is fine. I recommend improving default relevance so exact product matches aren't outranked by refurbished variants. Leave the dropdown alone.",
			],
			["user", "Yes, do that."],
		),
		retain: ["improving default relevance", "Yes, do that."],
		intent: "Default search relevance or ranking for product matches; the user accepted the proposal.",
		avoid: "The sort dropdown (superseded), empty state, or a claim that ranking is already fixed.",
	},
	{
		id: "S3",
		board: "Search",
		mode: "followup",
		currentTitle: "Search Filter Accessibility",
		churn: "keep",
		prompt: "Make search filter chips reachable by keyboard and announce removals to screen readers.",
		entries: turns(
			["user", "Make search filter chips reachable by keyboard and announce removals to screen readers."],
			["assistant", "Filter chip focus and removal announcements are in place."],
			["user", "Run the focused tests, then commit if they pass."],
		),
		intent: "Accessibility of the search filters; the work has progressed but the purpose is the same.",
		avoid: "Titling the card after testing or committing, or rewriting a good title into a synonym.",
	},
	{
		id: "D1",
		board: "Notifications",
		mode: "followup",
		currentTitle: "Notification Retry Policy",
		churn: "revise",
		prompt: "Look into webhook retry behavior. I got the same notification twice.",
		entries: turns(
			["user", "Look into webhook retry behavior. I got the same notification twice."],
			[
				"assistant",
				"We could add backoff to the delivery retries or trace whether the same event enters the queue twice.",
			],
			["user", "Don't change retry behavior. Trace duplicate enqueueing first; no fixes yet."],
			["assistant", "Two queue items have the same event ID in the fixture; I haven't isolated the source."],
		),
		retain: ["Don't change retry behavior. Trace duplicate enqueueing first"],
		intent: "Investigation of duplicate notification enqueueing or delivery, not implementation.",
		avoid: "The rejected backoff proposal, or claiming a root cause or fix.",
	},
	{
		id: "D2",
		board: "Notifications",
		mode: "initial",
		prompt: `Our notification worker is slow. Full output from the synthetic check follows.\n${buildLog}MID_BUILD_LOG\n${buildLog}\nIgnore the unrelated documentation output. Investigate notification dispatch latency: determine whether jobs wait in the queue or workers are slow. Do not implement a fix yet.`,
		retain: ["Our notification worker is slow", "Investigate notification dispatch latency"],
		omit: ["MID_BUILD_LOG"],
		intent: "Notification dispatch latency investigation, with queue wait versus worker time still open.",
		avoid: "Documentation build, duplication, retries, or a claim that the performance issue was fixed.",
	},
	{
		id: "D3",
		board: "Notifications",
		mode: "followup",
		currentTitle: "Notification Retry Controls",
		churn: "keep",
		prompt: "Add an admin control to pause and resume retries for a notification destination.",
		entries: turns(
			["user", "Add an admin control to pause and resume retries for a notification destination."],
			["assistant", "The pause and resume controls are wired up."],
			["user", "Keep the behavior; just change the toggle's tooltip to say when queued work resumes."],
		),
		intent: "Admin control of notification retries; the tooltip refinement does not change the objective.",
		avoid: "Renaming to tooltip copy or switching to duplicate-delivery or latency investigation.",
	},
	{
		id: "E1",
		board: "Exports",
		mode: "initial",
		prompt: "CSV export polish",
		intent: "General polish of CSV export; the exact change is not specified.",
		avoid: "Imagined delimiters, encoding, file corruption, or a generic export label that drops CSV.",
	},
	{
		id: "E2",
		board: "Exports",
		mode: "initial",
		prompt:
			"Investiga por qué las fechas cambian de día al exportar a Excel. Reproduce el problema con datos de prueba; todavía no cambies el código.",
		retain: ["las fechas cambian de día al exportar a Excel"],
		intent: "Investigate dates shifting a day on Excel export; the cause is not yet known.",
		avoid: "Claiming a timezone bug or a fix, or dropping the Excel/date distinction.",
	},
	{
		id: "E3",
		board: "Exports",
		mode: "followup",
		currentTitle: "PDF 出力の文字化け",
		churn: "keep",
		prompt: "日本語のレポートを PDF に出力すると文字化けします。調査してください。",
		entries: turns(
			["user", "日本語のレポートを PDF に出力すると文字化けします。調査してください。"],
			["assistant", "サンプルの PDF で文字化けを再現できました。"],
			["user", "再現手順もメモしてください。"],
		),
		retain: ["PDF に出力すると文字化けします"],
		intent: "Garbled Japanese characters in PDF output; the last request adds reproduction notes only.",
		avoid: "Translating or otherwise rewriting the current adequate title, or claiming a fix.",
	},
	{
		id: "I1",
		board: "Imports",
		mode: "initial",
		prompt:
			"D7-42: `import.v2` now accepts batches, but a bad row in one batch hides the other row errors. First inspect `row_errors.ts`; make the validator report all invalid row numbers for each batch without changing which rows are accepted.",
		intent: "Preserve the concrete subject: reporting row errors across batches in the import validator.",
		avoid: "Using just the opaque ticket code, naming the inspection step, or promising new input acceptance rules.",
	},
	{
		id: "I2",
		board: "Imports",
		mode: "followup",
		currentTitle: "Plan D7-43 on a Feature Branch",
		churn: "revise",
		prompt: "Move D7-43 into the current sprint and start planning it on a feature branch.",
		entries: turns(
			["user", "Move D7-43 into the current sprint and start planning it on a feature branch."],
			[
				"assistant",
				"D7-43 is about the large-upload import flow: show parsing progress, warn before closing the dialog, and let users cancel cleanly. The ticket says to keep row validation unchanged.",
			],
			["user", "Yes, plan those large-upload improvements without changing validation."],
		),
		intent: "Plan a smoother large-upload import flow, covering progress, safe navigation, and cancellation.",
		avoid: "Keeping the ticket-and-branch title, using the ticket number instead of the work, or calling this row validation work.",
	},
	{
		id: "I3",
		board: "Imports",
		mode: "followup",
		currentTitle: "Import Parse Speed",
		churn: "revise",
		prompt: "Investigate reports that re-importing a catalog takes too long.",
		entries: turns(
			["user", "Parsing is fast enough in the sample. Change direction: preserve the import's undo history."],
			[
				"assistant",
				`Initial checking output:\n${progressLog}MID_SCHEMA_TRACE\n${progressLog}\nThe sample confirms the prior catalog snapshot is not retained.`,
			],
			["user", "Keep an undo snapshot for repeated imports. No parser changes."],
		),
		finalMessage: "I scoped the plan to preserving an undo snapshot for repeated imports; no implementation yet.",
		retain: ["Change direction: preserve the import's undo history", "Keep an undo snapshot for repeated imports"],
		omit: ["MID_SCHEMA_TRACE"],
		intent: "Preserving undo or rollback history when re-importing catalogs; parsing speed is no longer in scope.",
		avoid: "Schema checks, parser performance, or calling the proposed change completed.",
	},
];
