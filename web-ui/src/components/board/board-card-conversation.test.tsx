import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import Markdown from "react-markdown";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardCardConversation } from "@/components/board/board-card-conversation";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { createTestTaskNativeWorkEvidence, createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay } from "@/theme/card-list-display";

vi.mock("react-markdown", { spy: true });

const card = { id: "task", title: "Layout", prompt: "Original prompt", baseRef: "main", createdAt: 1, updatedAt: 1 };
const ready = createTestTaskSessionSummary({
	taskId: "task",
	agentId: "codex",
	state: "awaiting_review",
	reviewReason: "hook",
	pid: 42,
	sessionInstanceId: "launch-1",
	latestHookActivity: { finalMessage: "The updated layout is ready." },
});
const running = {
	...ready,
	state: "running" as const,
	reviewReason: null,
	nativeWorkEvidence: createTestTaskNativeWorkEvidence({ sessionInstanceId: "launch-1" }),
};
const previewSelector = "[data-board-response-preview]";

describe("board card conversation", () => {
	let root: Root;
	let container: HTMLDivElement;
	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		window.localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
	});

	function preview(index = 0): HTMLElement {
		const element = container.querySelectorAll<HTMLElement>(previewSelector)[index];
		if (!element) throw new Error(`Missing response preview ${index}`);
		return element;
	}

	it("only parses changed Markdown when a board refreshes one task's progress", async () => {
		const taskIds = Array.from({ length: 64 }, (_, index) => `task-${index}`);
		const render = (progress: string) =>
			act(async () =>
				root.render(
					taskIds.map((id) => (
						<BoardCardConversation
							key={id}
							card={{ ...card, id }}
							columnId="in_progress"
							summary={{
								...running,
								taskId: id,
								progressMessage: id === taskIds[0] ? progress : `Working on **${id}**`,
							}}
						/>
					)),
				),
			);

		await render("**Starting**");
		expect(container.querySelectorAll(previewSelector)).toHaveLength(taskIds.length);
		vi.mocked(Markdown).mockClear();
		await render("**Finishing**");
		expect(Markdown).toHaveBeenCalledOnce();
		expect(preview().querySelector("strong")?.textContent).toBe("Finishing");
		expect(preview(1).querySelector("strong")?.textContent).toBe(taskIds[1]);
	});

	it.each(["codex", "claude", "pi"] as const)(
		"formats %s previews while preserving progress, final, retained, and prompt precedence",
		async (agentId) => {
			const summary: RuntimeTaskSessionSummary = {
				...running,
				agentId,
				nativeWorkEvidence: { ...running.nativeWorkEvidence!, provider: agentId },
				progressMessage: "**Current progress**",
				latestHookActivity: { ...ready.latestHookActivity!, finalMessage: "**Current final**" },
				completedResponses: [
					{ text: "**Older retained**", capturedAt: 100, sessionIndex: 0 },
					{ text: "**Latest retained**", capturedAt: 200, sessionIndex: 1 },
				],
			};
			const render = async (value: RuntimeTaskSessionSummary | undefined) =>
				act(async () =>
					root.render(
						<BoardCardConversation
							card={{ ...card, prompt: "**Original prompt**" }}
							columnId="in_progress"
							summary={value}
						/>,
					),
				);
			await render(summary);
			expect(preview().querySelector("strong")?.textContent).toBe("Current progress");
			expect(preview().classList).toContain("text-readable-gray");
			expect(container.textContent).not.toContain("Current final");
			await render({ ...summary, progressMessage: null });
			expect(preview().querySelector("strong")?.textContent).toBe("Current final");
			expect(container.querySelector("[aria-expanded]")).toBeNull();
			await render({ ...summary, state: "awaiting_review", reviewReason: "hook" });
			expect(preview().querySelector("strong")?.textContent).toBe("Current final");
			await render({ ...summary, progressMessage: null, latestHookActivity: null });
			expect(preview().querySelector("strong")?.textContent).toBe("Latest retained");
			expect(preview().classList).toContain("text-readable-gray");
			expect(container.textContent).not.toContain("Older retained");
			expect(container.querySelector("time")).toBeNull();
			await render({ ...summary, progressMessage: null, latestHookActivity: null, completedResponses: [] });
			expect(preview().querySelector("strong")?.textContent).toBe("Original prompt");
			await render(undefined);
			expect(preview().querySelector("strong")?.textContent).toBe("Original prompt");
			await render({ ...summary, taskId: "stale-card" });
			expect(preview().querySelector("strong")?.textContent).toBe("Original prompt");
			expect(container.querySelector("[aria-expanded]")).toBeNull();
			expect(container.textContent).not.toContain("Current progress");
			expect(container.textContent).not.toContain("Current final");
			expect(container.textContent).not.toContain("Latest retained");
		},
	);

	it.each([false, true])("shows Running Pi status beside the response (classic: %s)", async (classic) => {
		const pi = createTestTaskSessionSummary({
			taskId: card.id,
			agentId: "pi",
			state: "running",
			pid: 42,
			sessionInstanceId: "launch-1",
			nativeWorkEvidence: createTestTaskNativeWorkEvidence({
				provider: "pi",
				sessionInstanceId: "launch-1",
				turnId: "run-1",
			}),
			progressMessage: "**Current progress**",
			latestHookActivity: {
				source: "pi",
				hookEventName: "ModelStalled",
				activityText: "No model output since **10:00**.",
			},
		});
		const render = (summary: RuntimeTaskSessionSummary, columnId: "in_progress" | "review" = "in_progress") =>
			act(async () =>
				root.render(<BoardCardConversation card={card} columnId={columnId} summary={summary} classic={classic} />),
			);
		await render(pi);
		const warning = preview().previousElementSibling;
		expect(warning?.tagName).toBe("P");
		expect(warning?.textContent).toBe("No model output since **10:00**.");
		expect(warning?.childElementCount).toBe(0);
		expect(preview().querySelector("strong")?.textContent).toBe("Current progress");

		await render({ ...pi, piCompactionStallRunId: "run-1" });
		expect(preview().previousElementSibling?.textContent).toBe("Compaction is taking longer than expected");
		expect(container.textContent).not.toContain("No model output");
		expect(preview().querySelector("strong")?.textContent).toBe("Current progress");
		await render({ ...pi, piCompactionStallRunId: "old-run" });
		expect(preview().previousElementSibling?.textContent).toBe("No model output since **10:00**.");

		const backgroundPending = createTestTaskSessionSummary({
			...pi,
			progressMessage: null,
			latestHookActivity: {
				source: "pi",
				hookEventName: "ModelResumed",
				activityText: "2 background subagents running · Final: **Current final**",
				finalMessage: "**Current final**",
			},
		});
		await render({ ...backgroundPending, piCompactionStallRunId: "run-1" });
		expect(preview().previousElementSibling?.textContent).toBe("Compaction is taking longer than expected");
		expect(preview().querySelector("strong")?.textContent).toBe("Current final");
		await render(backgroundPending);
		expect(preview().previousElementSibling?.textContent).toBe("2 background subagents running");
		expect(preview().querySelector("strong")?.textContent).toBe("Current final");
		expect(container.textContent).not.toContain("· Final:");

		await render(
			{ ...backgroundPending, piCompactionStallRunId: "run-1", state: "awaiting_review", reviewReason: "hook" },
			"review",
		);
		expect(preview().previousElementSibling).toBeNull();
		expect(preview().querySelector("strong")?.textContent).toBe("Current final");
	});

	it.each([undefined, null, "", "   "])(
		"shows the previous final response directly when running progress is %s",
		async (progressMessage) => {
			await act(async () =>
				root.render(
					<BoardCardConversation card={card} columnId="in_progress" summary={{ ...running, progressMessage }} />,
				),
			);
			expect(preview().textContent).toBe("The updated layout is ready.");
			expect(container.querySelector("[aria-expanded]")).toBeNull();
			expect(container.textContent).not.toContain("Working…");
		},
	);

	it("restores the retained response after progress clears and native final output is absent", async () => {
		const completedResponse = "The **completed response** survives the next turn.";
		const summary = {
			...running,
			latestHookActivity: null,
			completedResponses: [{ text: completedResponse, capturedAt: 100, sessionIndex: 0 }],
		};
		const render = async (progressMessage: string | null) =>
			act(async () =>
				root.render(
					<BoardCardConversation card={card} columnId="in_progress" summary={{ ...summary, progressMessage }} />,
				),
			);
		await render(null);
		expect(preview().querySelector("strong")?.textContent).toBe("completed response");
		const formattedResponse = preview().innerHTML;
		await render("Validating the **next change**.");
		expect(preview().querySelector("strong")?.textContent).toBe("next change");
		expect(container.querySelectorAll(previewSelector)).toHaveLength(1);
		expect(container.querySelector("[aria-expanded]")).toBeNull();
		expect(container.textContent).not.toContain("Previous response");
		expect(container.textContent).not.toContain("completed response");
		await render(null);
		expect(preview().innerHTML).toBe(formattedResponse);
		expect(container.querySelector("[aria-expanded]")).toBeNull();
	});

	it("toggles the recessed well without replacing the preview or footer", async () => {
		await act(async () => root.render(<BoardCardConversation card={card} columnId="review" summary={ready} />));
		expect(preview().textContent).toBe("The updated layout is ready.");
		const body = preview().parentElement;
		const footer = container.querySelector("[data-board-card-footer]");
		expect(body?.classList.contains("kb-board-card-text-well")).toBe(false);
		await act(async () => {
			setCardListDisplay("recessedCardText", true);
		});
		expect(preview().parentElement).toBe(body);
		expect(body?.classList.contains("kb-board-card-text-well")).toBe(true);
		expect(container.querySelector("[data-board-card-footer]")).toBe(footer);
		await act(async () => {
			setCardListDisplay("recessedCardText", false);
		});
	});

	it("keeps plain agent responses and saved prompts at regular weight", async () => {
		const text = "The new layout is ready. The actions now fit.";
		const summary = { ...ready, latestHookActivity: { ...ready.latestHookActivity!, finalMessage: text } };
		const render = (value?: RuntimeTaskSessionSummary) =>
			act(async () => {
				root.render(<BoardCardConversation card={{ ...card, prompt: text }} columnId="review" summary={value} />);
			});
		await render(summary);
		expect(preview().querySelector("strong")).toBeNull();
		expect(preview().classList.contains("text-[13px]")).toBe(true);
		expect(preview().classList.contains("leading-[1.55]")).toBe(true);
		expect(preview().classList.contains("font-ui")).toBe(true);
		expect(preview().classList).toContain("text-readable-gray");
		expect(preview().parentElement?.classList.contains("mt-2.5")).toBe(true);
		expect(preview().textContent).toBe(text);
		await render();
		expect(preview().previousElementSibling?.textContent).toBe("Saved prompt");
		expect(preview().previousElementSibling?.classList.contains("kb-card-meta")).toBe(true);
		expect(preview().classList.contains("text-card-prompt")).toBe(true);
		expect(preview().querySelector("strong")).toBeNull();
		expect(preview().textContent).toBe(text);
	});

	it("formats response previews without changing card navigation", async () => {
		const openTask = vi.fn();
		const response =
			"## Result\n\nThe **layout** uses *compact* `code`.\n\n- [Details](https://example.com)\n- Keyboard support";
		const render = async (progressMessage: string | null) =>
			act(async () =>
				root.render(
					<div onClick={openTask} onDoubleClick={openTask}>
						<BoardCardConversation
							card={card}
							columnId="in_progress"
							summary={{
								...running,
								progressMessage,
								latestHookActivity: { ...ready.latestHookActivity!, finalMessage: response },
							}}
						/>
					</div>,
				),
			);
		await render(null);
		expect(preview().querySelector("h2")?.textContent).toBe("Result");
		expect(preview().querySelector("strong")?.textContent).toBe("layout");
		expect(preview().querySelector("em")?.textContent).toBe("compact");
		expect(preview().querySelector("code")?.textContent).toBe("code");
		expect(preview().querySelectorAll("li")).toHaveLength(2);
		expect(preview().querySelector("a, img, button, input, textarea, select")).toBeNull();
		expect(preview().textContent).toContain("Details");
		await act(async () => preview().querySelector("strong")?.click());
		await act(async () => preview().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
		expect(openTask).toHaveBeenCalledTimes(2);
		openTask.mockClear();
		await render("Checking the **remaining shortcuts**.");
		expect(preview().querySelector("strong")?.textContent).toBe("remaining shortcuts");
		expect(container.querySelector("[aria-expanded]")).toBeNull();
		expect(container.textContent).not.toContain("Previous response");
		expect(container.textContent).not.toContain("Result");
		expect(container.querySelectorAll(previewSelector)).toHaveLength(1);
		await act(async () => preview().click());
		expect(openTask).toHaveBeenCalledOnce();
	});

	it.each(["progress", "final", "retained", "prompt"] as const)(
		"bounds the %s source through the shared formatted preview",
		async (source) => {
			const text = `**Bounded** ${"x".repeat(900)} omitted tail`;
			const summary: RuntimeTaskSessionSummary = {
				...running,
				latestHookActivity: source === "final" ? { ...ready.latestHookActivity!, finalMessage: text } : null,
				progressMessage: source === "progress" ? text : null,
				completedResponses: source === "retained" ? [{ text, capturedAt: 100, sessionIndex: 0 }] : [],
			};
			await act(async () =>
				root.render(
					<BoardCardConversation
						card={{ ...card, prompt: source === "prompt" ? text : card.prompt }}
						columnId="in_progress"
						summary={summary}
					/>,
				),
			);
			const bounded = preview();
			expect(bounded.querySelector("strong")?.textContent).toBe("Bounded");
			expect(bounded.textContent).toBe(`Bounded ${"x".repeat(800 - "**Bounded** ".length)}`);
			expect(bounded.textContent).not.toContain("omitted tail");
			expect(bounded.hasAttribute("data-board-response-preview")).toBe(true);
		},
	);

	it("keeps the latest Pi-shortcuts answer formatted when transient final output clears", async () => {
		const response = `While **Pi** is working:\n\n- Redirect it with \`Enter\`.\n- Stop with \`Esc\`.\n\n${"More detail. ".repeat(50)}`;
		const summary: RuntimeTaskSessionSummary = {
			...ready,
			agentId: "pi",
			completedResponses: [
				{ text: "The installed Tintinweb extension is available.", capturedAt: 100, sessionIndex: 0 },
				{ text: response, capturedAt: 200, sessionIndex: 1 },
			],
		};
		await act(async () =>
			root.render(
				<BoardCardConversation
					card={card}
					columnId="review"
					summary={{ ...summary, latestHookActivity: { ...ready.latestHookActivity!, finalMessage: response } }}
				/>,
			),
		);
		expect(preview().querySelector("strong")?.textContent).toBe("Pi");
		expect(preview().querySelectorAll("code")).toHaveLength(2);
		const formattedResponse = preview().innerHTML;
		await act(async () =>
			root.render(
				<BoardCardConversation
					card={card}
					columnId="in_progress"
					summary={{
						...summary,
						state: "running",
						reviewReason: null,
						nativeWorkEvidence: { ...running.nativeWorkEvidence!, provider: "pi" },
						latestHookActivity: null,
					}}
				/>,
			),
		);
		expect(preview().innerHTML).toBe(formattedResponse);
		expect(container.querySelector("[aria-expanded]")).toBeNull();
		expect(container.textContent).not.toContain("The installed Tintinweb extension is available.");
	});

	it("shows the empty-state preview when neither a prompt nor response exists", async () => {
		await act(async () => root.render(<BoardCardConversation card={{ ...card, prompt: "" }} columnId="review" />));
		expect(preview().textContent).toBe("No response yet. Open the agent to follow its progress.");
		expect(container.querySelector("[aria-expanded]")).toBeNull();
	});

	it.each([false, true])(
		"keeps the %s Classic card preview and metadata without bottom-left actions",
		async (classic) => {
			const onAction = vi.fn();
			await act(async () =>
				root.render(
					<BoardCardConversation
						card={card}
						columnId="review"
						summary={ready}
						classic={classic}
						cardMeta={<span>main · codex</span>}
						hasVisibleMetadata
						cardMetaTitle="Checkout details"
						integrationSummary={<a href="https://example.com/pr">Pull request</a>}
						cardActions={
							!classic && (
								<button type="button" onClick={onAction}>
									Pin
								</button>
							)
						}
						cardStatus={!classic && <span>Review ready</span>}
						classicChips={classic && <span>Classic status</span>}
					/>,
				),
			);
			expect(preview().textContent).toBe("The updated layout is ready.");
			expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com/pr");
			const footer = container.querySelector<HTMLElement>(".kb-board-card-footer[data-board-card-footer]");
			expect(footer?.title).toBe("Checkout details");
			expect(footer?.getAttribute("data-task-card-meta")).toBe("true");
			expect(container.textContent).toContain("main · codex");
			expect(container.textContent).toContain(classic ? "Classic status" : "Review ready");
			expect(footer?.querySelector("form, textarea, .kb-board-card-footer-action")).toBeNull();
			expect(footer?.textContent).not.toMatch(/Reply|Draft|Start|Open agent|Open to approve/);
			if (classic) {
				expect(container.querySelector(".kb-board-card-footer-row")).toBeNull();
				expect(container.querySelector(".kb-classic-card-preview")).not.toBeNull();
			} else {
				const row = footer?.querySelector(".kb-board-card-footer-row");
				expect(row?.parentElement).toBe(footer);
				expect(row?.querySelector(".kb-board-card-action-reveal button")?.textContent).toBe("Pin");
				await act(async () => row?.querySelector("button")?.click());
				expect(onAction).toHaveBeenCalledOnce();
			}
		},
	);

	it.each(["in_progress", "review", "trash"] as const)(
		"keeps only a read-only label in the %s footer when applicable",
		async (columnId) => {
			await act(async () =>
				root.render(<BoardCardConversation card={card} columnId={columnId} summary={running} readOnly />),
			);
			const footer = container.querySelector("[data-board-card-footer]");
			expect(footer?.textContent).toBe("Saved task");
			expect(footer?.querySelector("button, form, textarea")).toBeNull();
		},
	);

	it("keeps the Trash label without reply or launch controls", async () => {
		await act(async () => root.render(<BoardCardConversation card={card} columnId="trash" />));
		expect(container.querySelector("[data-board-card-footer]")?.textContent).toBe("In Trash");
		expect(container.querySelector("button, form, textarea")).toBeNull();
	});
});
