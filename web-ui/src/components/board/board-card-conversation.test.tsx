import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardCardConversation } from "@/components/board/board-card-conversation";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { BoardReplyDrafts } from "@/state/board-reply-drafts";
import { createTestTaskNativeWorkEvidence, createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay } from "@/theme/card-list-display";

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
			expect(container.textContent).not.toContain("Current final");
			await render({ ...summary, progressMessage: null });
			expect(preview().querySelector("strong")?.textContent).toBe("Current final");
			expect(container.querySelector("[aria-expanded]")).toBeNull();
			await render({ ...summary, state: "awaiting_review", reviewReason: "hook" });
			expect(preview().querySelector("strong")?.textContent).toBe("Current final");
			await render({ ...summary, progressMessage: null, latestHookActivity: null });
			expect(preview().querySelector("strong")?.textContent).toBe("Latest retained");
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
			nativeWorkEvidence: createTestTaskNativeWorkEvidence({ provider: "pi", sessionInstanceId: "launch-1" }),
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
		await render(backgroundPending);
		expect(preview().previousElementSibling?.textContent).toBe("2 background subagents running");
		expect(preview().querySelector("strong")?.textContent).toBe("Current final");
		expect(container.textContent).not.toContain("· Final:");

		await render({ ...backgroundPending, state: "awaiting_review", reviewReason: "hook" }, "review");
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

	it("emphasizes a plain agent lead sentence, but does not reformat the saved prompt", async () => {
		const text = "The new layout is ready. The actions now fit.";
		const summary = { ...ready, latestHookActivity: { ...ready.latestHookActivity!, finalMessage: text } };
		const render = (value?: RuntimeTaskSessionSummary) =>
			act(async () => {
				root.render(<BoardCardConversation card={{ ...card, prompt: text }} columnId="review" summary={value} />);
			});
		await render(summary);
		const lead = preview().querySelector("strong");
		expect(lead?.textContent).toBe("The new layout is ready.");
		expect(lead?.classList.contains("font-semibold")).toBe(true);
		expect(lead?.classList.contains("text-text-primary")).toBe(true);
		expect(preview().classList.contains("text-[13px]")).toBe(true);
		expect(preview().classList.contains("leading-[1.55]")).toBe(true);
		expect(preview().classList.contains("font-normal")).toBe(true);
		expect(preview().classList).toContain(
			"text-[color:color-mix(in_srgb,var(--color-text-primary)_78%,var(--color-text-secondary))]",
		);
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

	it.for([true, false])("opens a draft without sending while the agent is busy (Classic=%s)", async (classic) => {
		const sendInput = vi.fn();
		await act(async () =>
			root.render(
				<BoardCardConversation
					card={card}
					columnId="in_progress"
					summary={running}
					classic={classic}
					replyScope={{ projectId: "project", drafts: new BoardReplyDrafts(), sendInput }}
				/>,
			),
		);
		const reply = container.querySelector("button");
		expect(reply?.textContent).toBe(classic ? "Draft reply" : "Reply");
		expect(reply?.parentElement?.classList.contains("kb-board-card-reply-focus-reveal")).toBe(!classic);
		expect(reply?.parentElement?.parentElement?.hasAttribute("data-board-card-footer")).toBe(true);
		expect(reply?.tabIndex).toBe(0);
		await act(async () => reply?.focus());
		expect(document.activeElement).toBe(reply);
		await act(async () => reply?.click());
		expect(container.querySelector("form")?.closest(".kb-board-card-reply-focus-reveal")).toBeNull();
		const send = container.querySelector<HTMLButtonElement>('button[type="submit"]');
		expect(send?.disabled).toBe(true);
		expect(document.getElementById(send?.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
			"The agent is busy. Your reply stays here as a draft",
		);
		expect(sendInput).not.toHaveBeenCalled();
	});

	it("keeps a draft across navigation and readiness changes, and submits only explicitly to the current launch", async () => {
		const drafts = new BoardReplyDrafts();
		const key = JSON.stringify(["project", card.id, card.createdAt]);
		drafts.edit(key, "Please check keyboard focus.\nThen check the narrow layout.");
		const sendInput = vi.fn(async () => ({ ok: true }));
		const render = async (summary: RuntimeTaskSessionSummary) =>
			act(async () =>
				root.render(
					<BoardCardConversation
						card={card}
						columnId="review"
						summary={summary}
						replyScope={{ projectId: "project", drafts, sendInput }}
					/>,
				),
			);
		await render({ ...ready, state: "running" });
		expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
		await act(async () => root.render(null));
		await render(ready);
		expect(container.querySelector("textarea")?.value).toContain("Please check keyboard focus.");
		expect(preview().textContent).toBe("The updated layout is ready.");
		await render({ ...ready, sessionInstanceId: "launch-2" });
		expect(sendInput).not.toHaveBeenCalled();
		await act(async () =>
			container
				.querySelector("textarea")
				?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
		);
		expect(sendInput).not.toHaveBeenCalled();
		await act(async () =>
			container
				.querySelector("textarea")
				?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })),
		);
		expect(sendInput).toHaveBeenCalledExactlyOnceWith(
			"task",
			"Please check keyboard focus.\nThen check the narrow layout.",
			{
				intent: "submit",
				appendNewline: true,
				preferTerminal: false,
				replyToSessionInstanceId: "launch-2",
			},
		);
		const confirmation = container.querySelector('[role="status"]');
		expect(confirmation?.textContent).toBe("Reply sent");
		expect(confirmation?.closest(".kb-board-card-reply-focus-reveal")).toBeNull();
		expect(drafts.get(key).text).toBe("");
	});

	it.each(["no chat", "stale chat", "trash", "read-only"] as const)(
		"does not offer replies for %s cards",
		async (mode) => {
			const drafts = new BoardReplyDrafts();
			const sendInput = vi.fn(async () => ({ ok: true }));
			drafts.edit(JSON.stringify(["project", card.id, card.createdAt]), "Keep this draft");
			await act(async () =>
				root.render(
					<BoardCardConversation
						card={card}
						columnId={mode === "trash" ? "trash" : "review"}
						summary={mode === "no chat" ? undefined : mode === "stale chat" ? { ...ready, startedAt: 0 } : ready}
						readOnly={mode === "read-only"}
						replyScope={{ projectId: "project", drafts, sendInput }}
					/>,
				),
			);
			expect(container.querySelector("textarea, button")).toBeNull();
			expect(sendInput).not.toHaveBeenCalled();
			expect(drafts.get(JSON.stringify(["project", card.id, card.createdAt])).text).toBe("Keep this draft");
		},
	);

	it("keeps reply controls isolated from card navigation and retains drafts on rejection", async () => {
		const openTask = vi.fn();
		const drafts = new BoardReplyDrafts();
		const key = JSON.stringify(["project", card.id, card.createdAt]);
		drafts.edit(key, "Try this");
		const sendInput = vi.fn(async () => ({ ok: false, message: "Session changed" }));
		await act(async () =>
			root.render(
				<div onClick={openTask} onDoubleClick={openTask}>
					<BoardCardConversation
						card={card}
						columnId="review"
						summary={{
							...ready,
							latestHookActivity: {
								...ready.latestHookActivity!,
								finalMessage: "The **formatted result** is ready.",
							},
						}}
						replyScope={{ projectId: "project", drafts, sendInput }}
					/>
				</div>,
			),
		);
		expect(preview().querySelector("strong")?.textContent).toBe("formatted result");
		await act(async () => container.querySelector("textarea")?.click());
		await act(async () =>
			container.querySelector("textarea")?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })),
		);
		await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("Session changed");
		expect(container.querySelector("textarea")?.value).toBe("Try this");
		await act(async () =>
			container.querySelector<HTMLButtonElement>('button[aria-label="Close reply, keep draft"]')?.click(),
		);
		expect(container.querySelector("textarea")).toBeNull();
		const continueDraft = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "Continue draft",
		);
		expect(continueDraft?.closest(".kb-board-card-reply-focus-reveal")).toBeNull();
		await act(async () => continueDraft?.click());
		expect(container.querySelector("textarea")?.value).toBe("Try this");
		expect(sendInput).toHaveBeenCalledOnce();
		expect(openTask).not.toHaveBeenCalled();
	});
});
