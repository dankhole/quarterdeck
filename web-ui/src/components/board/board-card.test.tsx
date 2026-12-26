import { readFileSync } from "node:fs";
import { URL } from "node:url";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BoardCard } from "@/components/board/board-card";
import { CompactTaskCard } from "@/components/board/compact-task-card";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { BoardReplyDrafts } from "@/state/board-reply-drafts";
import { installTestClassicStyle } from "@/test-utils/classic-style";
import {
	createTestTaskHookActivity,
	createTestTaskNativeWorkEvidence,
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "@/test-utils/task-session-factory";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay } from "@/theme/card-list-display";
import type { ReviewTaskWorktreeSnapshot } from "@/types";

let mockWorktreeSnapshot: ReviewTaskWorktreeSnapshot | undefined;

vi.mock("@/stores/project-metadata-store", () => ({
	useTaskWorktreeSnapshotValue: () => mockWorktreeSnapshot,
	getProjectPath: () => "/mock/project",
}));

vi.mock("@/utils/task-prompt", async () => {
	const actual = await vi.importActual<typeof import("@/utils/task-prompt")>("@/utils/task-prompt");
	return {
		...actual,
		truncateTaskPromptLabel: (prompt: string) => prompt.split("||")[0]?.trim() ?? "",
	};
});

function createCard(overrides?: Partial<Parameters<typeof BoardCard>[0]["card"]>) {
	return {
		id: "task-1",
		title: null,
		prompt: "Review API changes",
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function createSummary(
	state: RuntimeTaskSessionSummary["state"],
	overrides?: Partial<RuntimeTaskSessionSummary>,
): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		taskId: "task-1",
		state,
		agentId: "claude",
		sessionLaunchPath: "/tmp/worktree",
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		lastHookAt: 1,
		...overrides,
	});
}

/** Wrap content in providers required by BoardCard's tooltip usage. */
function Providers({ children }: { children: ReactNode }): React.ReactElement {
	return <TooltipProvider>{children}</TooltipProvider>;
}

describe("BoardCard", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		mockWorktreeSnapshot = undefined;
		window.localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
			x: 0,
			y: 0,
			left: 0,
			top: 0,
			width: 240,
			height: 32,
			right: 240,
			bottom: 32,
			toJSON: () => ({}),
		}));
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.restoreAllMocks();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it.for([true, false])(
		"places the same Board controls and content in the expected rows (Classic=%s)",
		async (classic, { onTestFinished }) => {
			onTestFinished(installTestClassicStyle(classic).dispose);
			const onStart = vi.fn();
			const onClick = vi.fn();
			const card = createCard({ title: "Review API changes", agentId: "pi", baseRef: "trunk" });
			await act(async () =>
				root.render(
					<Providers>
						<BoardCard card={card} columnId="review" layout="board" onStart={onStart} onClick={onClick} />
					</Providers>,
				),
			);
			const header = container.querySelector("[data-board-card-header]");
			const footer = container.querySelector("[data-board-card-footer]");
			const start = container.querySelector<HTMLButtonElement>('[aria-label="Start task"]');
			const preview = container.querySelector("[data-board-response-preview]");
			expect(header?.querySelector("p")?.classList.contains("truncate")).toBe(classic);
			expect(header?.contains(start)).toBe(classic);
			expect(footer?.contains(start)).toBe(!classic);
			expect(preview?.closest(".kb-board-card-text-well") !== null).toBe(classic);
			expect(footer?.querySelector(".kb-board-card-meta") !== null).toBe(!classic);
			expect(footer?.querySelector("[data-board-card-agent-badge]")?.textContent).toBe(classic ? "Pi" : undefined);
			await act(async () => start?.click());
			expect(onStart).toHaveBeenCalledExactlyOnceWith(card.id);
			expect(onClick).not.toHaveBeenCalled();
		},
	);

	it("keeps the Classic Tasks sidebar actions separate from card navigation and obeys chip settings", async ({
		onTestFinished,
	}) => {
		onTestFinished(installTestClassicStyle().dispose);
		const onClick = vi.fn();
		const onMoveToTrash = vi.fn();
		const card = createCard({ title: "Review API changes", agentId: "pi", baseRef: "trunk" });
		await act(async () =>
			root.render(
				<Providers>
					<BoardCard
						card={card}
						columnId="review"
						onMoveToTrash={onMoveToTrash}
						onClick={onClick}
						sessionSummary={createSummary("awaiting_review", { reviewReason: "error", agentId: "pi" })}
					/>
				</Providers>,
			),
		);
		const header = container.querySelector("[data-board-card-header]");
		const open = header?.querySelector<HTMLButtonElement>(".kb-compact-task-trigger");
		const trash = header?.querySelector<HTMLButtonElement>(
			'[data-board-card-footer] .kb-board-card-action-reveal [aria-label="Move task to trash"]',
		);
		expect(open?.textContent).toBe(card.title);
		expect(open?.contains(trash ?? null)).toBe(false);
		expect(container.querySelector("[data-board-card-status-row]")?.textContent).toContain("Error");
		expect(container.querySelector("[data-board-card-agent-badge]")?.textContent).toBe("Pi");
		expect(container.querySelector(".kb-classic-sidebar-meta")?.textContent).toContain("from trunk");
		await act(async () => trash?.click());
		expect(onMoveToTrash).toHaveBeenCalledExactlyOnceWith(card.id);
		expect(onClick).not.toHaveBeenCalled();
		await act(async () => {
			setCardListDisplay("showAgent", false);
			setCardListDisplay("showStatusIcons", false);
		});
		expect(container.querySelector("[data-board-card-agent-badge]")).toBeNull();
		expect(container.querySelector("[data-board-card-status-row]")?.textContent ?? "").not.toContain("Error");
		await act(async () => open?.click());
		expect(onClick).toHaveBeenCalledExactlyOnceWith(card.id);
	});

	it("applies independent finishes to Board and sidebar while leaving Classic alone", async ({ onTestFinished }) => {
		const classic = installTestClassicStyle(false);
		onTestFinished(classic.dispose);
		await act(async () => {
			root.render(
				<Providers>
					<BoardCard card={createCard({ id: "rich" })} columnId="in_progress" layout="board" />
					<BoardCard card={createCard({ id: "compact" })} columnId="review" layout="sidebar" />
					<BoardCard card={createCard({ id: "trash" })} columnId="trash" layout="board" />
				</Providers>,
			);
		});
		expect(container.querySelectorAll('[data-task-card-style="wash"]')).toHaveLength(2);
		expect(
			container.querySelector('.kb-board-card-shell-compact[data-sidebar-card-style="corner-cap"]'),
		).not.toBeNull();
		for (const finish of ["standard", "wash", "cast", "dock"] as const) {
			await act(async () => setCardListDisplay("taskCardStyle", finish));
			expect(container.querySelectorAll(`[data-task-card-style="${finish}"]`)).toHaveLength(2);
		}
		for (const sidebar of ["vertical-shelf", "corner-cap", "inset-pair"] as const) {
			await act(async () => setCardListDisplay("sidebarCardStyle", sidebar));
			expect(
				container.querySelector(`.kb-board-card-shell-compact[data-sidebar-card-style="${sidebar}"]`),
			).not.toBeNull();
			expect(container.querySelectorAll('[data-task-card-style="dock"]')).toHaveLength(2);
		}
		await act(async () => classic.set(true));
		expect(
			container.querySelector("[data-task-card-style], [data-sidebar-card-style], [data-task-card-status-stack]"),
		).toBeNull();
		expect(container.querySelectorAll(".kb-classic-card-header")).toHaveLength(2);
	});

	it.each([true, false])("selects cards with the accent ring without replacing their tint (rich=%s)", async (rich) => {
		const style = document.createElement("style");
		const moduleUrl = import.meta.url;
		style.textContent =
			readFileSync(new URL("../../styles/board.css", moduleUrl), "utf8") +
			":root { --color-accent: #0084ff; --color-card: #24292e; --color-border: #30363d; --color-compact-selection: #1d3b58; }";
		document.head.append(style);
		const card = createCard({ colorIndex: 0 });
		const render = (selected: boolean) =>
			act(async () =>
				root.render(
					<Providers>
						<BoardCard
							card={card}
							columnId="review"
							layout={rich ? "board" : "sidebar"}
							selected={selected}
							onClick={vi.fn()}
						/>
					</Providers>,
				),
			);
		try {
			await render(false);
			const shell = container.querySelector<HTMLElement>(".kb-board-card-shell")!;
			const before = getComputedStyle(shell).backgroundColor;
			const tint = shell.style.getPropertyValue("--task-card-tint");
			await render(true);
			expect(shell.dataset.selected).toBe("true");
			expect(getComputedStyle(shell).backgroundColor).toBe(before);
			expect(shell.style.getPropertyValue("--task-card-tint")).toBe(tint);
			expect(getComputedStyle(shell).boxShadow).toBe("inset 0 0 0 1px var(--color-card-selection)");
			await act(async () => setCardListDisplay("tintSidebarCards", false));
			expect(shell.classList.contains("kb-board-card-tinted")).toBe(rich);
			expect(shell.style.getPropertyValue("--task-card-tint")).toBe(rich ? tint : "");
		} finally {
			style.remove();
		}
	});

	it("keeps completed response text out of compact cards", async () => {
		await act(async () => {
			root.render(
				<Providers>
					<BoardCard
						card={createCard()}
						columnId="review"
						sessionSummary={createSummary("awaiting_review", {
							completedResponses: [{ text: "A retained completed response", capturedAt: 1, sessionIndex: 0 }],
						})}
					/>
				</Providers>,
			);
		});

		expect(container.textContent).toContain("Review API changes");
		expect(container.textContent).not.toContain("A retained completed response");
	});
	it("puts a compact running card’s link line directly after the metadata", async () => {
		await act(async () =>
			root.render(
				<Providers>
					<BoardCard
						card={createCard({
							jiraLink: {
								linkId: "jira",
								host: "jira.example",
								key: "PROJ-5",
								url: "https://jira.example/browse/PROJ-5",
								linkedAt: 1,
							},
						})}
						columnId="in_progress"
						sessionSummary={createSummary("running", {
							pid: 42,
							sessionInstanceId: "launch",
							nativeWorkEvidence: createTestTaskNativeWorkEvidence({
								provider: "claude",
								sessionInstanceId: "launch",
							}),
						})}
						onClick={vi.fn()}
					/>
				</Providers>,
			),
		);
		const card = container.querySelector(".kb-board-card-shell-compact");
		const compactCard = card?.querySelector(".kb-compact-task-body");
		const footer = compactCard?.querySelector("[data-board-card-footer]");
		const links = compactCard?.nextElementSibling;
		expect(compactCard?.querySelector('[data-task-status="running"]')).not.toBeNull();
		expect(footer?.querySelector("[data-board-card-action-rail]")).not.toBeNull();
		expect(compactCard?.hasAttribute("data-task-card-links-follow")).toBe(true);
		expect(links?.querySelector('[aria-label="Open Jira issue PROJ-5"]')).not.toBeNull();
		expect(links?.classList.contains("mt-[3px]")).toBe(true);
		expect(links?.classList.contains("pb-2")).toBe(true);
		expect(links?.classList.contains("px-3")).toBe(true);
	});

	it.each(["standard", "wash", "cast", "dock"] as const)(
		"keeps Activity and linked Tasks cards at 76px through focus and actions (%s)",
		async (finish) => {
			const style = document.createElement("style");
			const moduleUrl = import.meta.url;
			style.textContent = readFileSync(new URL("../../styles/board.css", moduleUrl), "utf8");
			document.head.append(style);
			try {
				await act(async () => {
					setCardListDisplay("taskCardStyle", finish);
					setCardListDisplay("twoLineTitles", true);
					root.render(
						<Providers>
							<CompactTaskCard
								title="Investigate an unusually long title that needs a second line"
								status="failed"
								agentLabel="Pi"
								project={{ id: "international-integrations", name: "International Integrations" }}
								pinned
								onUnpin={vi.fn()}
								unreadReview
								onClick={vi.fn()}
								actions={<button type="button">Edit title</button>}
							/>
							<BoardCard
								card={createCard({
									pullRequestLink: {
										linkId: "pr",
										url: "https://github.com/org/repo/pull/482",
										provider: "github",
										host: "github.com",
										namespace: "org",
										repo: "repo",
										number: 482,
										linkedAt: 1,
									},
									jiraLink: {
										linkId: "jira",
										host: "jira.example",
										key: "PROJ-5",
										url: "https://jira.example/browse/PROJ-5",
										linkedAt: 1,
									},
								})}
								columnId="review"
								layout="sidebar"
								onClick={vi.fn()}
								onMoveToTrash={vi.fn()}
							/>
						</Providers>,
					);
				});
				const activity = container.querySelector<HTMLElement>(".kb-compact-task-card.kb-compact-task-body")!;
				const tasks = container.querySelector<HTMLElement>(".kb-board-card-shell-compact")!;
				const taskBody = tasks.querySelector<HTMLElement>(".kb-compact-task-body")!;
				const links = tasks.querySelector<HTMLElement>(".kb-compact-task-links")!;
				const frame = () =>
					[activity, tasks].map((element) => getComputedStyle(element).getPropertyValue("block-size"));
				expect(frame()).toEqual(["76px", "76px"]);
				expect(getComputedStyle(links).flexBasis).toBe("20px");
				expect(taskBody.hasAttribute("data-task-card-links-follow")).toBe(true);
				expect(taskBody.querySelector(".kb-compact-task-title-row")?.textContent).toBe("Review API changes");
				expect(links.querySelector('[aria-label="Open Jira issue PROJ-5"]')).not.toBeNull();
				expect(links.querySelector('[aria-label="Open pull request #482"]')).not.toBeNull();
				const open = activity.querySelector<HTMLButtonElement>("button.kb-compact-task-trigger")!;
				await act(async () => open.focus());
				expect(document.activeElement).toBe(open);
				expect(activity.querySelector(".kb-meta-text")?.textContent).toContain("International Integrations");
				expect(getComputedStyle(activity.querySelector(".kb-card-status-on-focus")!).position).toBe("absolute");
				expect(frame()).toEqual(["76px", "76px"]);
				await act(async () => tasks.querySelector<HTMLButtonElement>('[aria-label="Move task to trash"]')?.focus());
				expect(links.querySelector('[aria-label="Open Jira issue PROJ-5"]')).not.toBeNull();
				expect(frame()).toEqual(["76px", "76px"]);
			} finally {
				style.remove();
			}
		},
	);

	it("keeps the rich footer metadata and status when no tray actions exist", async () => {
		await act(async () =>
			root.render(
				<Providers>
					<BoardCard
						card={createCard({ baseRef: "feature/shared", agentId: "pi" })}
						columnId="review"
						layout="board"
						readOnly
						onClick={vi.fn()}
					/>
				</Providers>,
			),
		);
		const shell = container.querySelector(".kb-board-card-shell-rich");
		expect(shell?.hasAttribute("data-board-card-tray")).toBe(false);
		expect(shell?.querySelector("[data-board-card-footer] .kb-board-card-meta")?.textContent).toContain(
			"feature/shared",
		);
		expect(shell?.querySelector("[data-board-card-footer] [data-task-status]")).not.toBeNull();
	});

	it("uses one focusable rich tray for Start, Unpin and Trash without opening the card", async () => {
		const onClick = vi.fn();
		const onStart = vi.fn();
		const onTogglePin = vi.fn();
		const onMoveToTrash = vi.fn();
		await act(async () =>
			root.render(
				<Providers>
					<BoardCard
						card={createCard({ pinned: true })}
						columnId="review"
						layout="board"
						onClick={onClick}
						onStart={onStart}
						onTogglePin={onTogglePin}
						onMoveToTrash={onMoveToTrash}
					/>
				</Providers>,
			),
		);
		const shell = container.querySelector(".kb-board-card-shell-rich");
		const footer = shell?.querySelector("[data-board-card-footer]");
		expect(shell?.getAttribute("data-board-card-tray")).toBe("true");
		const start = footer?.querySelector<HTMLButtonElement>('button[aria-label="Start task"]');
		const unpin = footer?.querySelector<HTMLButtonElement>('button[aria-label="Unpin task"]');
		const trash = footer?.querySelector<HTMLButtonElement>('button[aria-label="Move task to trash"]');
		expect(start?.textContent).toBe("Start");
		expect(unpin?.closest("[data-board-card-action-rail]")).not.toBeNull();
		expect(footer?.querySelector('[data-task-card-indicator="pin"] button')).toBeNull();
		expect(footer?.querySelector('[data-task-card-indicator="pin"] .lucide-pin')).not.toBeNull();
		const statusId = footer?.querySelector("[data-task-status]")?.closest("[id]")?.id;
		expect(shell?.getAttribute("aria-describedby")?.split(" ")).toContain(statusId);
		for (const button of [start, unpin, trash]) {
			await act(async () => button?.focus());
			expect(document.activeElement).toBe(button);
			await act(async () => button?.click());
		}
		expect(onStart).toHaveBeenCalledExactlyOnceWith("task-1");
		expect(onTogglePin).toHaveBeenCalledExactlyOnceWith("task-1");
		expect(onMoveToTrash).toHaveBeenCalledExactlyOnceWith("task-1");
		expect(onClick).not.toHaveBeenCalled();
	});

	it("opens a rich card from footer space and the title while keeping replies inside the card", async () => {
		const card = createCard();
		const summary = createSummary("awaiting_review");
		const onClick = vi.fn();
		const onDoubleClick = vi.fn();
		const drafts = new BoardReplyDrafts();
		await act(async () => {
			root.render(
				<Providers>
					<BoardCard
						card={card}
						columnId="review"
						layout="board"
						onClick={onClick}
						onDoubleClick={onDoubleClick}
						onTogglePin={vi.fn()}
						sessionSummary={summary}
						replyScope={{ projectId: "project", drafts, sendInput: vi.fn() }}
					/>
				</Providers>,
			);
		});
		const title = container.querySelector<HTMLElement>("[data-board-card-header]")!;
		const footer = container.querySelector<HTMLElement>("[data-board-card-footer]")!;
		expect(footer.classList.contains("mt-auto")).toBe(true);
		expect(footer.classList.contains("pt-2")).toBe(true);
		expect(footer.classList.contains("min-h-7")).toBe(true);
		expect(footer.closest(".kb-board-card-shell-rich")?.classList.contains("pb-1")).toBe(true);
		expect(footer.closest(".kb-board-card-shell-rich")?.classList.contains("min-h-40")).toBe(true);
		const titleText = title.querySelector("p");
		expect(titleText?.classList.contains("text-sm")).toBe(true);
		expect(titleText?.classList.contains("font-medium")).toBe(true);
		expect(titleText?.classList.contains("font-bold")).toBe(false);
		expect(titleText?.classList.contains("text-text-primary")).toBe(true);
		expect(titleText?.classList.contains("line-clamp-2")).toBe(true);
		const style = document.createElement("style");
		const moduleUrl = import.meta.url;
		style.textContent = readFileSync(new URL("../../styles/board.css", moduleUrl), "utf8");
		document.head.append(style);
		try {
			const action = footer.querySelector(".kb-board-card-footer-action")!;
			// This raw JSDOM stylesheet excludes the nested finish rules that set the rich tray to 36px.
			expect(getComputedStyle(footer).blockSize).toBe("28px");
			expect(getComputedStyle(action).blockSize).toBe("24px");
			expect(getComputedStyle(action).marginBlock).toBe("-2px");
			const rail = footer.querySelector(".kb-board-card-action-reveal")!;
			expect(getComputedStyle(rail).marginBlock).toBe("-2px");
			expect(rail.querySelector('[aria-label="Pin task to top"]')?.classList.contains("size-6!")).toBe(true);
		} finally {
			style.remove();
		}
		expect(footer.querySelector('[data-board-card-action-rail] button[aria-label="Pin task to top"]')).not.toBeNull();
		const replyArea = footer.firstElementChild as HTMLElement;
		await act(async () => {
			footer.click();
			replyArea.click();
			title.click();
		});
		expect(onClick).toHaveBeenCalledTimes(3);
		onClick.mockClear();
		const reply = replyArea.querySelector("button")!;
		await act(async () => reply.click());
		expect(container.querySelector("textarea")).not.toBeNull();
		await act(async () => {
			container.querySelector("textarea")!.click();
			container.querySelector("form")!.click();
			container.querySelector("textarea")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
			container.querySelector<HTMLButtonElement>('button[aria-label="Close reply, keep draft"]')!.click();
		});
		expect(container.querySelector("textarea")).toBeNull();
		await act(async () => {
			replyArea.querySelector("button")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		});
		expect(onClick).not.toHaveBeenCalled();
		expect(onDoubleClick).not.toHaveBeenCalled();
	});

	it.for([false, true])(
		"gives a long Board Trash title the full row above its controls (Classic=%s)",
		async (classic, { onTestFinished }) => {
			onTestFinished(installTestClassicStyle(classic).dispose);
			const title = `Review the full task description including a long identifier ${"x".repeat(70)}`;
			await act(async () =>
				root.render(
					<Providers>
						<BoardCard
							card={createCard({ title })}
							layout="board"
							columnId="trash"
							onUpdateTitle={vi.fn()}
							onRestoreFromTrash={vi.fn()}
						/>
					</Providers>,
				),
			);
			const heading = container.querySelector("[data-board-card-header]");
			expect(heading?.textContent).toBe(title);
			expect(heading?.classList.contains("wrap-anywhere")).toBe(true);
			expect(heading?.querySelector("button")).toBeNull();
			expect(
				container.querySelector('[data-board-card-footer] [aria-label="Restore task from trash"]'),
			).not.toBeNull();
			expect(container.querySelector('[aria-label="Edit title"]')).toBeNull();
		},
	);

	it.each(["board", "sidebar"] as const)("clears active failure indicators in Trash (%s)", async (layout) => {
		const card = createCard({ pinned: true });
		const sessionSummary = createSummary("awaiting_review", { reviewReason: "error" });
		const render = (columnId: "review" | "trash") =>
			act(async () => {
				root.render(
					<Providers>
						<BoardCard
							card={card}
							columnId={columnId}
							layout={layout}
							sessionSummary={sessionSummary}
							onRestoreFromTrash={vi.fn()}
						/>
					</Providers>,
				);
			});
		await render("review");
		expect(container.querySelector('[data-attention="failed"]')).not.toBeNull();
		await render("trash");
		expect(container.querySelector('[data-attention="failed"], [data-task-card-indicator="status"]')).toBeNull();
		expect(container.querySelector('[aria-label="Restore task from trash"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="Pinned in Trash"]')).not.toBeNull();
		await render("review");
		expect(container.querySelector('[data-attention="failed"]')).not.toBeNull();
	});

	it("lets trash tasks be pinned and hides permanent delete until unpinned", async () => {
		const onTogglePin = vi.fn();
		for (const pinned of [false, true, false]) {
			await act(async () => {
				root.render(
					<Providers>
						<BoardCard
							card={createCard({ pinned })}
							columnId="trash"
							layout="board"
							onTogglePin={onTogglePin}
							onRestoreFromTrash={vi.fn()}
							onHardDelete={vi.fn()}
						/>
					</Providers>,
				);
			});
			expect(Boolean(container.querySelector('button[aria-label="Delete task permanently"]'))).toBe(!pinned);
			const pin = container.querySelector<HTMLButtonElement>(
				`button[aria-label="${pinned ? "Unpin task" : "Pin task in trash"}"]`,
			);
			expect(pin).toBeInstanceOf(HTMLButtonElement);
			const controls = container.querySelector("[data-board-card-footer] > .ml-auto");
			expect(controls?.contains(pin)).toBe(true);
			expect(controls?.querySelector('[aria-label="Restore task from trash"]')).toBeInstanceOf(HTMLButtonElement);
			expect(Boolean(pin?.closest('[data-task-card-indicator="pin"]'))).toBe(pinned);
			expect(Boolean(pin?.closest("[data-board-card-action-rail]"))).toBe(!pinned);
			expect(pin?.classList.contains("kb-task-pin-action")).toBe(!pinned);
			expect(pin?.querySelector(".lucide-pin")?.getAttribute("fill")).toBe(pinned ? "currentColor" : "none");
			await act(async () => pin?.focus());
			expect(document.activeElement).toBe(pin);
			await act(async () => {
				pin?.click();
			});
		}
		expect(onTogglePin).toHaveBeenCalledTimes(3);
		expect(onTogglePin).toHaveBeenCalledWith("task-1");
	});

	it.for([true, false])(
		"uses the pinned indicator as the only unpin action on sidebar cards (Classic=%s)",
		async (classic, { onTestFinished }) => {
			onTestFinished(installTestClassicStyle(classic).dispose);
			const onTogglePin = vi.fn();
			const onClick = vi.fn();
			const onDoubleClick = vi.fn();
			const onRestoreFromTrash = vi.fn();
			await act(async () =>
				root.render(
					<Providers>
						<BoardCard
							card={createCard({ pinned: true })}
							columnId="review"
							onTogglePin={onTogglePin}
							onClick={onClick}
							onDoubleClick={onDoubleClick}
						/>
						<BoardCard
							card={createCard({ id: "trash-task", pinned: true })}
							columnId="trash"
							onTogglePin={onTogglePin}
							onRestoreFromTrash={onRestoreFromTrash}
						/>
					</Providers>,
				),
			);
			for (const task of container.querySelectorAll("[data-task-id]")) {
				const slot = task.querySelector('[data-task-card-indicator="pin"]');
				const unpin = task.querySelector<HTMLButtonElement>('button[aria-label="Unpin task"]');
				expect(unpin).toBeInstanceOf(HTMLButtonElement);
				expect(unpin?.tabIndex).toBe(0);
				expect(unpin?.parentElement?.closest("button")).toBeNull();
				expect(slot?.querySelector(".lucide-pin")).not.toBeNull();
				expect(task.querySelector('[data-board-card-action-rail] button[aria-label*="pin task" i]')).toBeNull();
				expect(Boolean(unpin?.closest(".kb-compact-task-tray"))).toBe(!classic);
				await act(async () => unpin?.focus());
				expect(document.activeElement).toBe(unpin);
				expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(classic ? "Unpin" : "Unpin task");
				await act(async () => {
					unpin?.click();
					unpin?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
				});
			}
			expect(onTogglePin.mock.calls).toEqual([["task-1"], ["trash-task"]]);
			expect(onClick).not.toHaveBeenCalled();
			expect(onDoubleClick).not.toHaveBeenCalled();
			await act(async () =>
				container.querySelector<HTMLButtonElement>('button[aria-label="Restore task from trash"]')?.click(),
			);
			expect(onRestoreFromTrash).toHaveBeenCalledExactlyOnceWith("trash-task");
		},
	);

	it("shows a loading state on the review trash button while moving to trash", async () => {
		await act(async () => {
			root.render(
				<Providers>
					<BoardCard card={createCard()} columnId="review" isMoveToTrashLoading />
				</Providers>,
			);
		});

		const trashButton = container.querySelector('button[aria-label="Move task to trash"]');
		expect(trashButton).toBeInstanceOf(HTMLButtonElement);
		expect((trashButton as HTMLButtonElement | null)?.disabled).toBe(true);
		expect(trashButton?.querySelector("svg.animate-spin")).toBeTruthy();
	});

	it("offers Edit prompt and Start instead of a session restart for a Review task without a chat", async () => {
		const onStart = vi.fn();
		const onEdit = vi.fn();
		const onClick = vi.fn();
		await act(async () => {
			root.render(
				<Providers>
					<BoardCard
						card={createCard()}
						columnId="review"
						layout="board"
						onStart={onStart}
						onEdit={onEdit}
						onClick={onClick}
						onRestartSession={() => {}}
					/>
				</Providers>,
			);
		});
		expect(container.querySelector('[data-task-status="not_started"]')?.getAttribute("aria-label")).toBe(
			"Not started",
		);
		expect(container.querySelector('[aria-label="Restart agent session"]')).toBeNull();
		const start = container.querySelector<HTMLButtonElement>('[aria-label="Start task"]');
		const edit = container.querySelector<HTMLButtonElement>('[aria-label="Edit prompt"]');
		expect(start?.textContent).toBe("Start");
		expect(start?.closest("[data-board-card-action-rail]")).toBeNull();
		expect(edit?.closest("[data-board-card-action-rail]")).not.toBeNull();
		await act(async () => start?.click());
		await act(async () => edit?.click());
		expect(onStart).toHaveBeenCalledWith("task-1");
		expect(onEdit).toHaveBeenCalledWith("task-1");
		expect(onClick).not.toHaveBeenCalled();
	});

	it("opens compact Review cards through a native button and only prewarms a live matched session", async () => {
		const onClick = vi.fn();
		const onTerminalWarmup = vi.fn();
		const render = (sessionSummary?: RuntimeTaskSessionSummary) =>
			act(async () => {
				root.render(
					<Providers>
						<BoardCard
							card={createCard()}
							columnId="review"
							sessionSummary={sessionSummary}
							onTerminalWarmup={onTerminalWarmup}
							onClick={onClick}
						/>
					</Providers>,
				);
			});
		const hover = (task: HTMLElement) =>
			act(async () => {
				task.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
				task.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
			});
		await render();
		const task = container.querySelector<HTMLButtonElement>('[data-task-id="task-1"] button')!;
		expect(task.type).toBe("button");
		await act(async () => task.click());
		expect(onClick).toHaveBeenCalledExactlyOnceWith("task-1");
		await hover(task);
		await render(createSummary("awaiting_review", { pid: null }));
		await hover(task);
		await render(createSummary("awaiting_review", { pid: 1234, startedAt: 0 }));
		await hover(task);
		expect(onTerminalWarmup).not.toHaveBeenCalled();
		await render(createSummary("awaiting_review", { pid: 1234 }));
		await hover(task);
		expect(onTerminalWarmup).toHaveBeenCalledExactlyOnceWith("task-1");
	});

	it("lets a task without a chat move directly to trash", async () => {
		const onMoveToTrash = vi.fn();
		await act(async () => {
			root.render(
				<Providers>
					<BoardCard card={createCard()} columnId="review" onMoveToTrash={onMoveToTrash} />
				</Providers>,
			);
		});

		const trashButton = container.querySelector<HTMLButtonElement>('button[aria-label="Move task to trash"]');
		expect(trashButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			trashButton?.click();
		});

		expect(onMoveToTrash).toHaveBeenCalledWith("task-1");
	});

	it.each([
		{ name: "saved prompt", summary: undefined, label: "Start task", starts: true },
		{
			name: "failed first launch",
			summary: createTestTaskSessionSummary({ state: "awaiting_review", reviewReason: "error" }),
			label: "Restart",
			starts: true,
		},
		{
			name: "stopped chat",
			summary: createSummary("idle", { pid: null, resumeSessionId: "saved-chat" }),
			label: "Restart agent session",
			starts: false,
		},
	])(
		"offers one keyboard-accessible sidebar action for a $name without opening the card",
		async ({ summary, label, starts }) => {
			vi.useFakeTimers();
			try {
				const onStart = vi.fn();
				const onRestartSession = vi.fn();
				const onClick = vi.fn();
				await act(async () => {
					root.render(
						<Providers>
							<BoardCard
								card={createCard()}
								columnId="review"
								layout="sidebar"
								sessionSummary={summary}
								onStart={onStart}
								onRestartSession={onRestartSession}
								onClick={onClick}
							/>
						</Providers>,
					);
				});
				await act(async () => vi.advanceTimersByTimeAsync(1_000));
				const buttons = container.querySelectorAll<HTMLButtonElement>("[data-board-card-footer] button");
				expect(buttons).toHaveLength(1);
				const action = buttons[0]!;
				expect(action.getAttribute("aria-label")).toBe(label);
				expect(action.textContent).toBe("");
				await act(async () => action.focus());
				expect(document.activeElement).toBe(action);
				await act(async () => action.click());
				expect(starts ? onStart : onRestartSession).toHaveBeenCalledExactlyOnceWith("task-1");
				expect(starts ? onRestartSession : onStart).not.toHaveBeenCalled();
				expect(onClick).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each([true, false])("keeps editing first and Trash last in the footer (rich=%s)", async (rich) => {
		const onRestartSession = vi.fn();
		await act(async () => {
			root.render(
				<Providers>
					<BoardCard
						card={createCard()}
						columnId="in_progress"
						layout={rich ? "board" : "sidebar"}
						sessionSummary={createSummary("running")}
						onRestartSession={onRestartSession}
						onMoveToTrash={() => {}}
						onTogglePin={() => {}}
						onUpdateTitle={() => {}}
					/>
				</Providers>,
			);
		});
		const rail = container.querySelector("[data-board-card-footer] [data-board-card-action-rail]")!;
		expect(rail.closest("[data-board-card-header], button")).toBeNull();
		const labels = Array.from(rail.querySelectorAll("button"), (action) => action.getAttribute("aria-label"));
		expect(labels).toEqual([
			"Edit title",
			"Pin task to top",
			"Force restart agent session",
			"Force move task to trash",
		]);
		for (const label of labels) {
			const action = rail.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
			expect(action.tabIndex).toBe(0);
			await act(async () => action.focus());
			expect(document.activeElement).toBe(action);
		}
		await act(async () =>
			rail.querySelector<HTMLButtonElement>('button[aria-label="Force restart agent session"]')?.click(),
		);
		expect(onRestartSession).toHaveBeenCalledExactlyOnceWith("task-1");
	});

	it("shows Shared beside sidebar branch metadata only for a shared checkout", async () => {
		for (const shared of [true, false]) {
			await act(async () =>
				root.render(
					<Providers>
						<BoardCard card={createCard({ useWorktree: !shared })} columnId="review" layout="sidebar" />
					</Providers>,
				),
			);
			const label = container.querySelector(
				".kb-compact-task-trigger .kb-card-shared, .kb-board-card-shell-compact .kb-card-shared",
			);
			expect(label?.textContent).toBe(shared ? "Shared" : undefined);
			if (shared) {
				expect(label?.getAttribute("title")).toBe("Will use project folder (not isolated)");
				expect(label?.querySelector("svg")).toBeNull();
				expect(label?.classList.contains("border")).toBe(true);
				const meta = label?.parentElement;
				expect(meta?.textContent).toMatch(/from main.*Shared/);
				expect(meta?.querySelectorAll(".kb-card-shared")).toHaveLength(1);
			}
		}
	});

	it("keeps the full compact title width when the footer actions receive focus", async () => {
		const style = document.createElement("style");
		const moduleUrl = import.meta.url;
		style.textContent = readFileSync(new URL("../../styles/board.css", moduleUrl), "utf8");
		document.head.append(style);
		try {
			await act(async () =>
				root.render(
					<Providers>
						<BoardCard card={createCard()} columnId="review" onClick={vi.fn()} onMoveToTrash={vi.fn()} />
					</Providers>,
				),
			);
			const titleRow = container.querySelector<HTMLElement>("[data-board-card-header]")!;
			const action = container.querySelector<HTMLButtonElement>(
				'[data-board-card-footer] .kb-board-card-action-reveal button[aria-label="Move task to trash"]',
			)!;
			expect(Number.parseFloat(getComputedStyle(titleRow).paddingRight || "0")).toBe(0);
			await act(async () => action.focus());
			expect(document.activeElement).toBe(action);
			// JSDOM does not invalidate its computed style cache when only focus changes.
			action.dataset.testFocused = "true";
			expect(Number.parseFloat(getComputedStyle(titleRow).paddingRight || "0")).toBe(0);
		} finally {
			style.remove();
		}
	});

	it.each([true, false])("keeps failed Restart on the bottom line outside the hover rail (rich=%s)", async (rich) => {
		window.localStorage.setItem(CARD_LIST_DISPLAY_STORAGE_KEY, JSON.stringify({ taskCardStyle: "standard" }));
		vi.useFakeTimers();
		try {
			const onRestartSession = vi.fn();
			const onClick = vi.fn();
			await act(async () => {
				root.render(
					<Providers>
						<BoardCard
							card={createCard()}
							columnId="review"
							layout={rich ? "board" : "sidebar"}
							onClick={onClick}
							sessionSummary={createSummary("awaiting_review", { reviewReason: "error" })}
							onMoveToTrash={vi.fn()}
							onRestartSession={onRestartSession}
							replyScope={{ projectId: "project", drafts: new BoardReplyDrafts(), sendInput: vi.fn() }}
						/>
					</Providers>,
				);
			});
			const shell = container.querySelector('[data-task-id="task-1"]');
			expect(shell?.getAttribute("data-attention")).toBe("failed");
			const title = shell?.querySelector(rich ? "[data-board-card-header]" : ".kb-compact-task-title-row");
			expect(title?.querySelector("[data-task-status]")).toBeNull();
			const statusIcon = shell?.querySelector('[data-task-status="failed"] svg');
			expect(statusIcon?.getAttribute("width")).toBe("14");
			const restart = shell?.querySelector<HTMLButtonElement>('button[aria-label="Restart"]');
			expect(restart?.textContent).toBe("");
			expect(restart?.querySelector("svg")?.getAttribute("width")).toBe("14");
			expect(restart?.classList.contains("text-text-primary!")).toBe(true);
			const cluster = restart?.closest("[data-task-card-indicators]");
			if (rich) {
				expect(cluster).toBeNull();
				expect(shell?.querySelector('[data-task-card-indicator="restart"]')).toBeNull();
				expect(restart?.closest("[data-board-card-action-rail]")).not.toBeNull();
			} else expect(cluster).toBeNull();
			expect(restart?.classList.contains("bg-transparent")).toBe(true);
			if (rich) {
				const footer = restart?.closest("[data-board-card-footer]");
				expect(footer?.textContent).toContain("Reply");
				expect(footer?.classList.contains("kb-board-card-footer")).toBe(true);
				expect(title?.querySelector("[data-board-card-action-rail]")).toBeNull();
				expect(
					footer?.querySelector('[data-board-card-action-rail] button[aria-label="Move task to trash"]'),
				).not.toBeNull();
				expect(footer?.classList.contains("has-[form]:flex-wrap")).toBe(true);
				expect(footer?.contains(statusIcon ?? null)).toBe(true);
			} else {
				expect(restart?.closest(".kb-compact-task-tray")).not.toBeNull();
				expect(restart?.closest("[data-board-card-footer]")).not.toBeNull();
				expect(shell?.querySelector("button[title=Failed]")?.contains(restart ?? null)).toBe(false);
			}
			expect(Boolean(restart?.closest("[data-board-card-action-rail]"))).toBe(rich);
			expect(restart?.getAttribute("aria-disabled")).toBe("true");
			expect(restart?.classList.contains("size-6!")).toBe(true);
			expect(restart?.classList.contains("aria-disabled:text-card-icon!")).toBe(true);
			await act(async () => restart?.click());
			expect(onRestartSession).not.toHaveBeenCalled();
			await act(async () => restart?.focus());
			expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Restart available in a moment");
			await act(async () => vi.advanceTimersByTime(1000));
			expect(restart?.getAttribute("aria-disabled")).toBeNull();
			await act(async () => restart?.click());
			expect(onRestartSession).toHaveBeenCalledExactlyOnceWith("task-1");
			expect(onClick).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([true, false])(
		"shows the unseen review eye only while both display settings are on (rich=%s)",
		async (rich) => {
			await act(async () =>
				root.render(
					<Providers>
						<BoardCard
							card={createCard({ pinned: true })}
							columnId="review"
							layout={rich ? "board" : "sidebar"}
							onClick={vi.fn()}
							unreadReview
							sessionSummary={createSummary("awaiting_review")}
						/>
					</Providers>,
				),
			);
			const slot = () => container.querySelector('[data-task-card-indicator="status"]');
			const icon = () => slot()?.querySelector('[data-task-status="review"]');
			expect(icon()?.querySelector(".lucide-eye")).not.toBeNull();
			expect(slot()?.classList.contains("size-4")).toBe(true);
			await act(async () => {
				setCardListDisplay("showNewResultNotifications", false);
			});
			expect(slot()?.className).toBe("sr-only");
			expect(slot()?.previousElementSibling?.getAttribute("data-task-card-indicator")).toBe("pin");
			expect(icon()?.querySelector(".lucide-eye")).toBeNull();
			expect(icon()?.getAttribute("aria-label")).toBe("Ready for review");
			if (rich) {
				const descriptionId = icon()?.id;
				expect(descriptionId).toBeTruthy();
				expect(container.querySelector('[role="link"]')?.getAttribute("aria-describedby")?.split(" ")).toContain(
					descriptionId,
				);
			}
			await act(async () => {
				setCardListDisplay("showNewResultNotifications", true);
				setCardListDisplay("showStatusIcons", false);
			});
			expect(icon()?.querySelector(".lucide-eye")).toBeNull();
			expect(icon()?.getAttribute("aria-label")).toBe("Ready for review");
		},
	);

	it.each([
		["interrupted", null, "idle", "Interrupted"],
		["exit", 1, "review", "Ready for review · Exited with code 1"],
	] as const)(
		"exposes the full focusable board card status for a %s session",
		async (reviewReason, exitCode, visual, label) => {
			await act(async () => {
				root.render(
					<Providers>
						<BoardCard
							card={createCard()}
							columnId="review"
							layout="board"
							sessionSummary={createSummary("awaiting_review", { reviewReason, exitCode })}
							onClick={vi.fn()}
						/>
					</Providers>,
				);
			});
			const card = container.querySelector('[role="link"][data-task-id="task-1"]');
			const icon = card?.querySelector(`[data-task-status="${visual}"]`);
			expect(card?.hasAttribute("title")).toBe(false);
			const description = icon?.id ? icon : icon?.parentElement;
			expect(description?.getAttribute("title")).toBe(label);
			if (visual === "review") expect(icon?.querySelector("svg")).toBeNull();
			const descriptionIds = card?.getAttribute("aria-describedby")?.split(" ");
			expect(descriptionIds).toContain(description?.id);
			const meta = card?.querySelector("[data-board-card-footer] .kb-card-meta");
			expect(descriptionIds).toContain(meta?.id);
			expect(icon?.getAttribute("aria-label")).toBe(label);
			expect(icon?.hasAttribute("data-state")).toBe(false);
			expect(card?.querySelector(".kb-card-status-on-focus")?.textContent).toBe(label);
		},
	);

	it("shows the task harness badge on Review cards without a chat when enabled", async () => {
		await act(async () => {
			setCardListDisplay("showAgent", true);
		});
		await act(async () => {
			root.render(
				<Providers>
					<BoardCard card={createCard({ agentId: "claude" })} columnId="review" />
				</Providers>,
			);
		});

		expect(container.textContent).toContain("Claude");
	});

	it("shows the session harness badge instead of last tool activity", async () => {
		await act(async () => {
			setCardListDisplay("showAgent", true);
		});
		await act(async () => {
			root.render(
				<Providers>
					<BoardCard
						card={createCard()}
						columnId="in_progress"
						sessionSummary={createSummary("running", {
							agentId: "codex",
							latestHookActivity: {
								activityText: "Calling Read: src/index.ts",
								toolInputSummary: "src/index.ts",
								toolName: "Read",
								finalMessage: null,
								hookEventName: "raw_response_item",
								notificationType: null,
								source: "codex",
							},
						})}
					/>
				</Providers>,
			);
		});

		expect(container.textContent).toContain("Codex");
		expect(container.textContent).not.toContain("Read(src/index.ts)");
		expect(container.textContent).not.toContain("Calling Read");
	});

	it("shows an icon-only Needs input state with an attention edge for permission requests", async () => {
		await act(async () => {
			root.render(
				<Providers>
					<BoardCard
						card={createCard()}
						columnId="review"
						sessionSummary={createSummary("awaiting_review", {
							agentId: "codex",
							reviewReason: "hook",
							latestHookActivity: createTestTaskHookActivity({ hookEventName: "permissionRequest" }),
							outstandingInteraction: createTestTaskOutstandingInteraction({
								provider: "codex",
								kind: "permission",
								requestEventName: "permissionRequest",
							}),
						})}
					/>
				</Providers>,
			);
		});

		const shell = container.querySelector('[data-task-id="task-1"]');
		expect(shell?.getAttribute("data-attention")).toBe("needs_input");
		expect(shell?.querySelector('[role="img"][data-task-status="needs_input"]')?.getAttribute("aria-label")).toBe(
			"Needs input",
		);
		expect(container.textContent).not.toMatch(/Waiting for approval|Needs input|Codex/);
	});

	it.each([
		["permission", "Open to approve"],
		["question", "Open agent"],
	] as const)("uses existing card navigation for a %s request without submitting a reply", async (kind, label) => {
		const onClick = vi.fn();
		const sendInput = vi.fn();
		await act(async () =>
			root.render(
				<Providers>
					<BoardCard
						card={createCard()}
						columnId="review"
						layout="board"
						onClick={onClick}
						sessionSummary={createSummary("awaiting_review", {
							reviewReason: "hook",
							outstandingInteraction: createTestTaskOutstandingInteraction({ kind }),
						})}
						replyScope={{ projectId: "project", drafts: new BoardReplyDrafts(), sendInput }}
					/>
				</Providers>,
			),
		);
		const footer = container.querySelector("[data-board-card-footer]");
		const open = footer?.querySelector("button");
		expect(open?.textContent).toBe(label);
		expect(footer?.textContent).toContain("Reply");
		expect(container.querySelector('[data-task-status="needs_input"] svg')).not.toBeNull();
		expect(open?.classList.contains("kb-board-card-reply-reveal")).toBe(true);
		await act(async () => {
			setCardListDisplay("showStatusIcons", false);
		});
		expect(container.querySelector('[data-task-status="needs_input"] svg')).toBeNull();
		expect(container.querySelector('[data-attention="needs_input"]')).not.toBeNull();
		expect(open?.classList.contains("kb-board-card-reply-reveal")).toBe(true);
		await act(async () => open?.click());
		expect(onClick).toHaveBeenCalledExactlyOnceWith("task-1");
		expect(sendInput).not.toHaveBeenCalled();
	});

	describe("branch display precedence", () => {
		function createSnapshot(overrides?: Partial<ReviewTaskWorktreeSnapshot>): ReviewTaskWorktreeSnapshot {
			return {
				taskId: "task-1",
				path: "/tmp/worktree",
				branch: null,
				isDetached: false,
				headCommit: "abc1234",
				changedFiles: 0,
				additions: 0,
				deletions: 0,
				hasUnmergedChanges: false,
				behindBaseCount: null,
				behindRemoteBaseCount: null,
				conflictState: null,
				...overrides,
			};
		}

		it.each([
			[{ changedFiles: 0, additions: 0, deletions: 0 }, []],
			[{ changedFiles: 1, additions: 0, deletions: 3 }, ["1 file", "−3"]],
			[{ changedFiles: 2, additions: 3, deletions: 0 }, ["2 files", "+3"]],
			[{ changedFiles: 3, additions: 0, deletions: 0 }, ["3 files"]],
		] as const)("omits zero change counts from board cards (%o)", async (counts, visible) => {
			mockWorktreeSnapshot = createSnapshot({ branch: "topic", ...counts });
			await act(async () => {
				setCardListDisplay("showLineCounts", true);
				root.render(
					<Providers>
						<BoardCard card={createCard()} columnId="review" layout="board" />
					</Providers>,
				);
			});
			for (const label of visible) expect(container.textContent).toContain(label);
			expect(container.textContent).not.toMatch(/0 files|\+0|−0/);
			expect(container.textContent).toContain("topic");
		});

		it("shows the configured base in rich card metadata without inventing a branch", async () => {
			await act(async () => {
				setCardListDisplay("showAgent", true);
			});
			await act(async () => {
				root.render(
					<Providers>
						<BoardCard card={createCard({ baseRef: "trunk", agentId: "pi" })} columnId="review" layout="board" />
					</Providers>,
				);
			});
			const meta = container.querySelector("[data-board-card-footer] .kb-card-meta");
			expect(meta?.classList.contains("kb-board-card-meta")).toBe(true);
			expect(meta?.textContent).toContain("Pi");
			expect(meta?.textContent).toContain("from trunk");
			expect(meta?.getAttribute("title")).toMatch(/from trunk.*Pi/);
			expect(container.querySelector("[data-board-card-header]")?.textContent).not.toContain("from trunk");
			const shell = container.querySelector(".kb-board-card-shell-rich");
			expect(shell?.classList.contains("kb-board-card-tinted")).toBe(true);
			expect(shell?.getAttribute("style")).toMatch(/--task-card-tint: #[0-9A-F]{6}/iu);
		});

		it("prefers live metadata branch over stale card.branch", async () => {
			mockWorktreeSnapshot = createSnapshot({ branch: "live-branch" });
			await act(async () => {
				root.render(
					<Providers>
						<BoardCard
							card={createCard({ branch: "stale-branch" })}
							columnId="in_progress"
							sessionSummary={createSummary("running")}
						/>
					</Providers>,
				);
			});
			expect(container.textContent).toContain("live-branch");
			expect(container.textContent).not.toContain("stale-branch");
		});

		it("falls back to card.branch when metadata branch is null (detached HEAD)", async () => {
			mockWorktreeSnapshot = createSnapshot({ branch: null });
			await act(async () => {
				root.render(
					<Providers>
						<BoardCard
							card={createCard({ branch: "persisted-branch" })}
							columnId="review"
							sessionSummary={createSummary("awaiting_review")}
						/>
					</Providers>,
				);
			});
			expect(container.textContent).toContain("persisted-branch");
		});

		it("falls back to card.branch when no metadata is available", async () => {
			mockWorktreeSnapshot = undefined;
			await act(async () => {
				root.render(
					<Providers>
						<BoardCard
							card={createCard({ branch: "saved-branch" })}
							columnId="review"
							sessionSummary={createSummary("awaiting_review")}
						/>
					</Providers>,
				);
			});
			expect(container.textContent).toContain("saved-branch");
		});

		it("shows headCommit fallback when neither source has a branch", async () => {
			mockWorktreeSnapshot = createSnapshot({ branch: null, headCommit: "deadbeef12345678" });
			await act(async () => {
				root.render(
					<Providers>
						<BoardCard card={createCard()} columnId="in_progress" sessionSummary={createSummary("running")} />
					</Providers>,
				);
			});
			expect(container.textContent).toContain("deadbeef");
		});

		it.each([true, false])("clarifies detached task worktrees by base ref (rich=%s)", async (rich) => {
			mockWorktreeSnapshot = createSnapshot({
				branch: null,
				isDetached: true,
				headCommit: "deadbeef12345678",
			});
			await act(async () => {
				root.render(
					<Providers>
						<BoardCard
							card={createCard({ baseRef: "main" })}
							columnId="review"
							layout={rich ? "board" : "sidebar"}
							sessionSummary={createSummary("awaiting_review")}
						/>
					</Providers>,
				);
			});

			expect(container.textContent).toContain("from main");
			expect(container.textContent).not.toMatch(/detached from main|deadbeef/);
			const icon = container.querySelector('[role="img"][aria-label="Detached worktree"]');
			expect(icon?.getAttribute("title")).toContain("HEAD is at deadbeef");
			expect(icon?.querySelector(".lucide-git-commit-horizontal")).not.toBeNull();
		});

		it.each([true, false])("shows the dirty icon and keeps line counts opt-in (rich=%s)", async (rich) => {
			mockWorktreeSnapshot = createSnapshot({ branch: "topic", changedFiles: 3, additions: 11, deletions: 4 });
			await act(async () =>
				root.render(
					<Providers>
						<BoardCard card={createCard()} columnId="review" layout={rich ? "board" : "sidebar"} />
					</Providers>,
				),
			);
			expect(container.textContent).not.toContain("3 files +11 −4");
			expect(container.textContent).toContain("topic");
			const marker = container.querySelector('[aria-label="Uncommitted changes"]');
			expect(marker?.classList.contains("text-readable-status-red")).toBe(true);
			await act(async () => {
				setCardListDisplay("showLineCounts", true);
			});
			expect(container.textContent).toContain("3 files +11 −4");
			expect(container.querySelector('[aria-label="Uncommitted changes"]')).toBe(marker);
		});

		it("keeps whole footer items in priority order and retains the full summary when the rail appears", async () => {
			const onClick = vi.fn();
			const onDoubleClick = vi.fn();
			const onTogglePin = vi.fn();
			mockWorktreeSnapshot = createSnapshot({
				path: "/mock/project",
				branch: "topic",
				changedFiles: 3,
				additions: 11,
				deletions: 4,
			});
			await act(async () => {
				setCardListDisplay("showAgent", true);
				setCardListDisplay("showLineCounts", true);
				root.render(
					<Providers>
						<BoardCard
							card={createCard({
								useWorktree: false,
								workingDirectory: "/mock/project",
								pinned: true,
								agentId: "codex",
							})}
							columnId="review"
							layout="board"
							onClick={onClick}
							onDoubleClick={onDoubleClick}
							onTogglePin={onTogglePin}
						/>
					</Providers>,
				);
			});
			const footer = container.querySelector("[data-board-card-footer]");
			const meta = footer?.querySelector(".kb-board-card-meta");
			expect(
				Array.from(meta?.children ?? [])
					.filter((item) => !item.classList.contains("sr-only"))
					.map((item) => item.textContent),
			).toEqual(["3 files +11 −4", "topic", "Shared", "Codex"]);
			expect(meta?.querySelector(".truncate")?.getAttribute("title")).toBe("topic");
			expect(meta?.querySelector(".kb-card-additions")?.textContent).toBe("+11");
			expect(meta?.querySelector(".text-readable-status-red")?.textContent).toBe("−4");
			const cluster = footer?.querySelector("[data-task-card-indicators]");
			const stack = cluster?.querySelector("[data-task-card-status-stack]");
			expect(Array.from(stack?.children ?? [], (item) => item.getAttribute("data-task-card-indicator"))).toEqual([
				"status",
				"uncommitted",
			]);
			expect(cluster?.querySelector(':scope > [data-task-card-indicator="pin"]')).not.toBeNull();
			expect(meta?.querySelector('[aria-label="Uncommitted changes"]')).toBeNull();
			expect(container.querySelector('[data-board-card-header] [data-task-card-indicator="pin"]')).toBeNull();
			const unpin = footer?.querySelector<HTMLButtonElement>(
				'[data-board-card-action-rail] button[aria-label="Unpin task"]',
			);
			expect(cluster?.querySelector('button[aria-label="Unpin task"]')).toBeNull();
			expect(cluster?.querySelector(".lucide-pin")?.getAttribute("width")).toBe("14");
			expect(unpin?.querySelector(".lucide-pin-off")?.getAttribute("width")).toBe("14");
			await act(async () => footer?.querySelector<HTMLElement>('[aria-label="Uncommitted changes"]')?.focus());
			expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("3 uncommitted changes");
			await act(async () => {
				unpin?.focus();
				unpin?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
				unpin?.click();
				unpin?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
			});
			expect(onTogglePin).toHaveBeenCalledExactlyOnceWith("task-1");
			expect(onClick).not.toHaveBeenCalled();
			expect(onDoubleClick).not.toHaveBeenCalled();
			expect(footer?.getAttribute("title")).toContain("3 files +11 −4");
			expect(footer?.getAttribute("title")).toContain("Will use project folder");
			const status = footer?.querySelector("[data-task-status]");
			expect(status?.querySelector("svg")).not.toBeNull();
			await act(async () => {
				setCardListDisplay("showStatusIcons", false);
				setCardListDisplay("tintCardsByTask", false);
			});
			expect(footer?.querySelector("[data-task-status] svg")).toBeNull();
			expect(footer?.querySelector("[data-task-status]")?.getAttribute("aria-label")).toBe("Not started");
			expect(footer?.closest("[data-task-id]")?.classList.contains("kb-board-card-tinted")).toBe(false);
		});

		it("keeps assigned isolation separate from session launch drift", async () => {
			mockWorktreeSnapshot = createSnapshot({
				path: "/mock/project/.quarterdeck/worktrees/task-1",
				branch: "feature/assigned",
			});
			await act(async () => {
				root.render(
					<Providers>
						<BoardCard
							card={createCard({
								branch: "feature/stale",
								useWorktree: true,
								workingDirectory: "/mock/project/.quarterdeck/worktrees/task-1",
							})}
							columnId="in_progress"
							sessionSummary={createSummary("running", {
								sessionLaunchPath: "/mock/project",
							})}
						/>
					</Providers>,
				);
			});

			expect(container.textContent).not.toContain("Shared");
			expect(container.querySelector("svg.text-status-orange")).not.toBeNull();
		});
	});

	it("only shows the agent on rich cards, compact cards, and Trash rows when enabled", async () => {
		await act(async () =>
			root.render(
				<Providers>
					<BoardCard
						card={createCard({ id: "board", title: "On the board", agentId: "codex" })}
						columnId="review"
						layout="board"
					/>
					<BoardCard card={createCard({ id: "sidebar", agentId: "codex" })} columnId="in_progress" />
					<BoardCard card={createCard({ id: "trash", agentId: "codex" })} columnId="trash" layout="board" />
				</Providers>,
			),
		);
		expect(container.textContent).not.toContain("Codex");
		await act(async () => {
			setCardListDisplay("showAgent", true);
		});
		for (const id of ["board", "sidebar", "trash"]) {
			expect(container.querySelector(`[data-task-id="${id}"]`)?.textContent).toContain("Codex");
		}
		await act(async () => {
			setCardListDisplay("showAgent", false);
			setCardListDisplay("twoLineTitles", false);
		});
		expect(container.textContent).not.toContain("Codex");
		expect(container.querySelector('[title="On the board"]')?.classList.contains("line-clamp-2")).toBe(true);
	});

	it("does not show transient agent messages in card metadata", async () => {
		await act(async () => {
			setCardListDisplay("showAgent", true);
		});
		await act(async () => {
			root.render(
				<Providers>
					<BoardCard
						card={createCard()}
						columnId="in_progress"
						sessionSummary={createSummary("running", {
							agentId: "codex",
							latestHookActivity: {
								activityText: "Agent: checking the next file",
								toolName: null,
								toolInputSummary: null,
								finalMessage: null,
								hookEventName: "agent_message",
								notificationType: null,
								source: "codex",
							},
						})}
					/>
				</Providers>,
			);
		});

		expect(container.textContent).toContain("Codex");
		expect(container.textContent).not.toContain("checking the next file");
		expect(container.textContent).not.toContain("Agent:");
	});
});
