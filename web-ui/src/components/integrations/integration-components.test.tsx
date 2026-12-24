import type {
	RuntimeProjectIntegrationSettingsResponse,
	RuntimePullRequestStatusEntry,
	RuntimeTaskJiraLink,
	RuntimeTaskPullRequestLink,
} from "@runtime-contract";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeSettingsDialog } from "@/components/settings/runtime-settings-dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getDesktopProtectedDraftLabels } from "@/hooks/app/desktop-draft-protection";
import { type TaskIntegrationLinks, taskIntegrationStatusKey } from "@/hooks/integrations/task-integration-statuses";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { createTestRuntimeConfigResponse } from "@/test-utils/runtime-config-factory";
import type { BoardCard, BoardData } from "@/types";
import { IntegrationSettingsSection } from "./integration-settings-section";
import { LinkTaskDialog } from "./link-task-dialog";
import { TaskIntegrationPanel } from "./task-integration-panel";
import { TaskIntegrationSummary } from "./task-integration-summary";
import { TaskLinksMenu } from "./task-links-menu";

const mock = vi.hoisted(() => ({
	client: vi.fn(),
	saveRuntime: vi.fn(),
	statuses: vi.fn(),
	previewPR: vi.fn(),
	previewJira: vi.fn(),
	getSettings: vi.fn(),
	saveSettings: vi.fn(),
	setCredential: vi.fn(),
	clearCredential: vi.fn(),
	testConnection: vi.fn(),
}));
vi.mock("@/hooks/integrations/task-integration-status-provider", () => ({
	useTaskIntegrationStatus: (linked: TaskIntegrationLinks, _projectId?: string, linkOnly?: boolean) => {
		const context = !linkOnly ? mock.statuses() : null;
		const pr =
			linked.pullRequestLink &&
			context?.pullRequests.get(taskIntegrationStatusKey(linked.id, linked.pullRequestLink.linkId));
		const jira =
			linked.jiraLink && context?.jiraIssues.get(taskIntegrationStatusKey(linked.id, linked.jiraLink.linkId));
		return {
			projectId: context?.projectId ?? null,
			pullRequest: pr ? { ...pr, now: context.now } : undefined,
			jira: jira ? { ...jira, now: context.now } : undefined,
		};
	},
}));
vi.mock("@/resize/layout-customizations", () => ({
	useLayoutCustomizations: () => ({ resetLayoutCustomizations: vi.fn() }),
}));
vi.mock("@/runtime/use-runtime-config", () => ({
	useRuntimeConfig: (_enabled: boolean, _projectId: string, config: RuntimeConfigResponse | null) => ({
		config,
		isLoading: false,
		isSaving: false,
		save: mock.saveRuntime,
	}),
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: (projectId: string) => {
		mock.client(projectId);
		return {
			integrations: {
				previewPullRequestLink: { mutate: mock.previewPR },
				previewJiraLink: { mutate: mock.previewJira },
				getSettings: { query: mock.getSettings },
				saveSettings: { mutate: mock.saveSettings },
				setCredential: { mutate: mock.setCredential },
				clearCredential: { mutate: mock.clearCredential },
				testConnection: { mutate: mock.testConnection },
			},
		};
	},
}));

const repoLink: RuntimeTaskPullRequestLink = {
	linkId: "pr",
	url: "https://github.com/org/repo/pull/142",
	provider: "github",
	host: "github.com",
	namespace: "org",
	repo: "repo",
	number: 142,
	linkedAt: 1,
};
const jiraLink: RuntimeTaskJiraLink = {
	linkId: "jira",
	host: "jira.example",
	key: "PROJ-5",
	url: "https://jira.example/browse/PROJ-5",
	linkedAt: 1,
};
const now = 900_000;
const card: BoardCard = {
	id: "task",
	title: null,
	prompt: "",
	baseRef: "main",
	createdAt: 1,
	updatedAt: 1,
	pullRequestLink: repoLink,
	jiraLink,
};
const prData: NonNullable<RuntimePullRequestStatusEntry["lastSuccess"]>["data"] = {
	state: "open",
	number: 142,
	title: "Restore the tests",
	url: repoLink.url,
	headCommitSha: "head",
	headBranch: null,
	baseBranch: null,
	checks: {
		summary: "failed",
		commitSha: "head",
		items: [{ name: "Build", state: "failed", url: "https://checks.example/runs/142" }],
		truncated: false,
	},
	review: "changes_requested",
};
const prEntry: RuntimePullRequestStatusEntry = {
	taskId: card.id,
	linkId: repoLink.linkId,
	stale: false,
	refreshing: false,
	tracked: true,
	lastSuccess: { fetchedAt: now - 30_000, data: prData },
	lastAttempt: { at: now - 30_000, outcome: "ok", message: null },
};

const configured: RuntimeProjectIntegrationSettingsResponse = {
	settings: {
		repoHost: { kind: "github", baseUrl: "https://github.com" },
		jira: { baseUrl: "https://jira.example", authMode: "bearer", username: null },
	},
	credentials: { repoHost: "cli_fallback", jira: "saved" },
	credentialStoreAvailable: true,
};

let root: Root;
let container: HTMLDivElement;
const render = async (node: ReactNode) => act(async () => root.render(<TooltipProvider>{node}</TooltipProvider>));
const text = () => document.body.textContent ?? "";

function button(name: string) {
	const found = Array.from(document.querySelectorAll("button")).find(
		(element) => (element.getAttribute("aria-label") ?? element.textContent?.trim()) === name,
	);
	if (!found) throw new Error(`No button ${name}`);
	return found;
}
function input(label: string) {
	const found = Array.from(document.querySelectorAll("label")).find(
		(element) => element.textContent?.trim() === label,
	)?.control;
	if (!(found instanceof HTMLInputElement || found instanceof HTMLSelectElement)) throw new Error(`No field ${label}`);
	return found;
}
async function setValue(label: string, value: string) {
	const control = input(label);
	const select = control instanceof HTMLSelectElement;
	const prototype = select ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
	await act(async () => {
		Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(control, value);
		control.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
	});
}
async function click(name: string) {
	await act(async () => button(name).click());
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

describe("task card integration summary", () => {
	it("adds no markup to a card with no links and only the open link for an untracked PR", async () => {
		await render(<TaskIntegrationSummary card={{ id: card.id }} />);
		expect(container.innerHTML).toBe("");
		mock.statuses.mockReturnValue({
			now,
			projectId: "project",
			pullRequests: new Map([[taskIntegrationStatusKey(card.id, "pr"), { entry: { ...prEntry, tracked: false } }]]),
			jiraIssues: new Map(),
		});
		await render(<TaskIntegrationSummary card={{ id: card.id, pullRequestLink: repoLink }} />);
		expect(container.textContent).toBe("PR #142");
		expect(container.querySelector("a")?.href).toBe(repoLink.url);
		expect(container.querySelector("a")?.rel).toBe("noopener noreferrer");
	});
	it("shows checks, review and Jira, labels stale data, and omits status in Trash", async () => {
		mock.statuses.mockReturnValue({
			now,
			projectId: "project",
			pullRequests: new Map([[taskIntegrationStatusKey(card.id, "pr"), { entry: { ...prEntry, stale: true } }]]),
			jiraIssues: new Map([
				[
					taskIntegrationStatusKey(card.id, "jira"),
					{
						entry: {
							...prEntry,
							linkId: "jira",
							lastSuccess: {
								fetchedAt: now,
								data: {
									key: "PROJ-5",
									summary: "Build fixes",
									statusName: "In Review",
									statusCategory: "in_progress",
									url: jiraLink.url,
								},
							},
						},
					},
				],
			]),
		});
		await render(<TaskIntegrationSummary card={card} />);
		expect(text()).toContain("PR #142 · Stale · Checks failed · Changes requested");
		expect(text()).toContain("PROJ-5 · In Review");
		const links = [...container.querySelectorAll("a")];
		expect(links.map((link) => link.getAttribute("aria-label"))).toEqual([
			"Open pull request #142",
			"Open Jira issue PROJ-5",
		]);
		expect(links.every((link) => link.classList.contains("kb-task-link-key"))).toBe(true);
		const failures = container.querySelectorAll(".kb-task-failure-text");
		expect(failures).toHaveLength(1);
		expect(failures[0]?.textContent).toBe("Checks failed");
		expect(failures[0]?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
		expect(container.querySelector("[title]")?.getAttribute("title")).toContain("Last checked just now");
		await render(<TaskIntegrationSummary card={card} linkOnly />);
		expect(text()).not.toContain("Checks failed");
		expect(text()).not.toContain("In Review");
	});
	it("does not navigate for stored non-web URLs", async () => {
		await render(
			<TaskIntegrationSummary card={{ id: card.id, pullRequestLink: { ...repoLink, url: "file:///secret" } }} />,
		);
		expect(container.querySelector("a")).toBeNull();
		expect(text()).toBe("PR #142");
	});
});

describe("task Git integration panel", () => {
	it("shows reviewer counts only in detail and preserves the host review decision on the card", async () => {
		mock.statuses.mockReturnValue({
			now,
			projectId: "project",
			pullRequests: new Map([
				[
					taskIntegrationStatusKey(card.id, "pr"),
					{
						entry: {
							...prEntry,
							lastSuccess: {
								fetchedAt: now,
								data: {
									...prData,
									review: "review_required",
									reviewers: { approved: 1, changesRequested: 1, pending: 1 },
								},
							},
						},
					},
				],
			]),
			jiraIssues: new Map(),
		});
		await render(<TaskIntegrationSummary card={{ id: card.id, pullRequestLink: repoLink }} />);
		expect(text()).toBe("PR #142 · Checks failed · Review required");
		await render(<TaskIntegrationPanel projectId="project" card={card} localWorktree={null} setBoard={vi.fn()} />);
		await act(async () => {
			container.querySelector("summary")?.click();
		});
		expect(text()).toContain("Review required");
		expect(text()).toContain("1 of 3 approved · 1 requested changes · 1 pending");
	});
});

describe("link preview and confirmation", () => {
	it.each([
		["unreachable", "Unavailable"],
		["certificate_error", "Certificate not trusted — check VPN or corporate certificates"],
	])("requires preview and a separate confirmation even after %s", async (outcome, label) => {
		const onConfirm = vi.fn();
		mock.previewPR.mockResolvedValueOnce({ valid: false, message: "Use a pull request URL." });
		mock.previewPR.mockResolvedValueOnce({
			valid: true,
			tracked: true,
			outcome,
			link: repoLink,
			message: null,
			preview: null,
		});
		await render(
			<LinkTaskDialog
				projectId="project"
				kind="pull_request"
				replacing={false}
				onConfirm={onConfirm}
				onClose={vi.fn()}
			/>,
		);
		await setValue("Pull request URL", "not a PR");
		await click("Preview link");
		const validationError = document.querySelector('[role="alert"].text-readable-status-red');
		expect(validationError?.textContent).toBe("Use a pull request URL.");
		expect(onConfirm).not.toHaveBeenCalled();
		await setValue("Pull request URL", repoLink.url);
		await click("Preview link");
		expect(text()).toContain(`${label}. You can still save this link.`);
		expect(onConfirm).not.toHaveBeenCalled();
		await click("Link pull request");
		expect(mock.client).toHaveBeenLastCalledWith("project");
		expect(onConfirm).toHaveBeenCalledWith({
			kind: "pull_request",
			value: { ...repoLink, linkId: expect.any(String), linkedAt: expect.any(Number) },
		});
		expect(onConfirm.mock.lastCall?.[0].value.linkId).not.toBe(repoLink.linkId);
	});

	it("applies only the selected link through the optimistic board updater", async () => {
		mock.previewJira.mockResolvedValue({
			valid: true,
			tracked: false,
			outcome: "not_configured",
			link: jiraLink,
			message: null,
			preview: null,
		});
		let board: BoardData = { columns: [{ id: "review", title: "Review", cards: [card] }] };
		await render(
			<TaskIntegrationPanel
				projectId="project"
				card={card}
				localWorktree={null}
				setBoard={(update) => {
					board = typeof update === "function" ? update(board) : update;
				}}
			/>,
		);
		await act(async () => {
			container.querySelector("summary")?.click();
		});
		const chooseLinkAction = async (label: string, name: string) => {
			const trigger = button(label);
			await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
			const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
				(item) => item.textContent === name,
			);
			expect(item).toBeDefined();
			await act(async () => item?.click());
		};
		await chooseLinkAction(`More actions for ${jiraLink.key}`, "Replace Jira issue");
		await setValue("Jira issue URL or key", jiraLink.key);
		await click("Preview link");
		expect(board.columns[0]?.cards[0]?.jiraLink).toBe(jiraLink);
		await click("Replace Jira issue");
		expect(board.columns[0]?.cards[0]?.jiraLink).toMatchObject({
			...jiraLink,
			linkedAt: expect.any(Number),
			linkId: expect.any(String),
		});
		expect(board.columns[0]?.cards[0]?.jiraLink?.linkId).not.toBe(jiraLink.linkId);
		await chooseLinkAction(`More actions for PR #${repoLink.number}`, "Unlink pull request");
		expect(board.columns[0]?.cards[0]?.pullRequestLink).toBeNull();
		expect(board.columns[0]?.cards[0]?.jiraLink).not.toBeNull();
	});
});

describe("board task links menu", () => {
	it("opens Link and Replace dialogs and unlinks either kind without a Git view", async () => {
		let board: BoardData = { columns: [{ id: "review", title: "Review", cards: [card] }] };
		const draw = () =>
			render(
				<TaskLinksMenu
					card={board.columns[0]!.cards[0]!}
					projectId="folder-only"
					setBoard={(update) => {
						board = typeof update === "function" ? update(board) : update;
					}}
				/>,
			);
		const open = async () => {
			await act(async () => {
				container
					.querySelector("button")
					?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			});
		};
		const choose = async (name: string) => {
			const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
				(node) => node.textContent === name,
			);
			expect(item).toBeDefined();
			await act(async () => item?.click());
		};
		await draw();
		const trigger = container.querySelector("button");
		expect(trigger?.title).toBe("Manage task links");
		expect(trigger?.tabIndex).toBe(0);
		await open();
		await choose("Replace pull request");
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Replace pull request");
		await click("Cancel");
		await open();
		await choose("Unlink pull request");
		expect(board.columns[0]?.cards[0]?.pullRequestLink).toBeNull();
		expect(board.columns[0]?.cards[0]?.jiraLink).toEqual(jiraLink);
		await draw();
		await open();
		await choose("Unlink Jira issue");
		expect(board.columns[0]?.cards[0]?.jiraLink).toBeNull();
		await draw();
		await open();
		await choose("Link Jira issue");
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Link Jira issue");
	});
});

describe("project integration settings", () => {
	it("reports failed and successful integration saves by the footer without closing or losing the draft", async () => {
		mock.getSettings.mockResolvedValue(configured);
		mock.saveSettings
			.mockRejectedValueOnce(new Error("Integration write failed"))
			.mockImplementation(async ({ settings }) => ({ ...configured, settings }));
		const onOpenChange = vi.fn();
		await render(
			<RuntimeSettingsDialog
				open
				projectId="project"
				projects={[{ id: "project", path: "/test", name: "Test project" }]}
				initialSection="integrations"
				initialConfig={createTestRuntimeConfigResponse()}
				onOpenChange={onOpenChange}
			/>,
		);
		expect(getDesktopProtectedDraftLabels()).toEqual([]);
		await setValue("Repository base URL", "https://ghe.example");
		expect(getDesktopProtectedDraftLabels()).toEqual(["Settings"]);
		expect(text()).not.toContain("Save other settings");
		const save = button("Save integrations");
		expect(save.form?.closest("#settings-page-integrations")).not.toBeNull();
		expect(save.form?.contains(save)).toBe(false);
		expect(save.disabled).toBe(false);
		expect(mock.saveRuntime).not.toHaveBeenCalled();
		expect(onOpenChange).not.toHaveBeenCalled();
		const feedback = document.getElementById("settings-unsaved-changes")?.parentElement;
		await click("Save integrations");
		expect(feedback?.querySelector('[role="alert"]')?.textContent).toContain("Could not save integration settings");
		expect(save.form?.textContent).not.toContain("Could not save integration settings");
		expect(input("Repository base URL").value).toBe("https://ghe.example");
		expect(getDesktopProtectedDraftLabels()).toEqual(["Settings"]);
		expect(save.disabled).toBe(false);
		await click("Save integrations");
		expect(mock.saveSettings).toHaveBeenCalledTimes(2);
		expect(feedback?.querySelector('[role="alert"]')).toBeNull();
		expect(feedback?.querySelector('[role="status"]')?.textContent).toBe("Integration settings saved.");
		expect(getDesktopProtectedDraftLabels()).toEqual([]);
		expect(save.disabled).toBe(true);
		expect(onOpenChange).not.toHaveBeenCalled();
	});

	it("saves main settings independently of an invalid integration draft without changing projects", async () => {
		mock.getSettings.mockResolvedValue(configured);
		mock.saveSettings.mockImplementation(async ({ settings }) => ({ ...configured, settings }));
		const onOpenChange = vi.fn();
		const config = createTestRuntimeConfigResponse();
		mock.saveRuntime.mockResolvedValue({ ...config, groupBranchesByFolder: true });
		const draw = (projectId: string) =>
			render(
				<RuntimeSettingsDialog
					open
					projectId={projectId}
					projects={[
						{ id: "project", path: "/test", name: "Test project" },
						{ id: "other", path: "/other", name: "Other project" },
					]}
					initialSection="integrations"
					initialConfig={config}
					onOpenChange={onOpenChange}
				/>,
			);
		await draw("project");
		await setValue("Repository base URL", "invalid");
		await click("Save integrations");
		expect(text()).toContain("Enter a valid base URL");
		expect(document.activeElement).toBe(input("Repository base URL"));
		expect(mock.saveSettings).not.toHaveBeenCalled();
		await click("Git branches");
		await act(async () =>
			document.querySelector<HTMLButtonElement>('#settings-page-branches [role="switch"]')?.click(),
		);
		await click("Integrations");
		await draw("other");
		await click("Save other settings");
		expect(mock.saveRuntime).toHaveBeenCalledWith(expect.objectContaining({ groupBranchesByFolder: true }));
		expect(input("Repository base URL").value).toBe("invalid");
		expect(onOpenChange).not.toHaveBeenCalled();
		await setValue("Repository base URL", "https://ghe.example");
		await click("Save integrations");
		expect(mock.saveSettings).toHaveBeenCalledOnce();
		expect(mock.client.mock.lastCall).toEqual(["project"]);
		expect(mock.saveRuntime).toHaveBeenCalledOnce();
	});

	it("writes tokens only on explicit action and shows credentials and test failure without requiring a test to save", async () => {
		mock.getSettings.mockResolvedValue(configured);
		const receipt = { target: "repo_host", status: "ok", message: null };
		mock.setCredential.mockResolvedValue({
			...configured,
			credentials: { repoHost: "saved", jira: "saved" },
			credentialWrite: receipt,
		});
		mock.clearCredential.mockResolvedValue({ ...configured, credentialWrite: receipt });
		mock.testConnection.mockResolvedValue({
			outcome: "certificate_error",
			message: null,
			account: null,
			checkedAt: now,
		});
		mock.saveSettings.mockImplementation(async ({ settings }) => ({ ...configured, settings }));
		await render(<IntegrationSettingsSection projectId="project" disabled={false} />);
		expect(text()).toContain("Using gh login");
		expect(text()).toContain("Saved");
		const repoToken = input("Repository token");
		expect(repoToken).toMatchObject({ type: "password", value: "" });
		const describedBy = repoToken.getAttribute("aria-describedby")?.split(" ") ?? [];
		expect(describedBy.map((id) => document.getElementById(id)?.textContent).join(" ")).toContain(
			"Stored in your system keychain. Other programs running as you can read it; use a read-only token.",
		);
		expect(text()).toContain("Jira Server/Data Center (personal access token)");
		expect(text()).toContain("Jira Cloud (email + API token)");
		await setValue("Repository token", "test-write-only");
		expect(mock.setCredential).not.toHaveBeenCalled();
		await click("Save token");
		expect(mock.setCredential).toHaveBeenCalledWith({
			target: "repo_host",
			token: "test-write-only",
			expectedBaseUrl: "https://github.com",
		});
		expect(input("Repository token").value).toBe("");
		await click("Remove token");
		expect(mock.clearCredential).toHaveBeenCalledWith({ target: "repo_host", expectedBaseUrl: "https://github.com" });
		await click("Test connection");
		expect(text()).toContain("Certificate not trusted — check VPN or corporate certificates");
		expect(text()).not.toContain("Connected");
		expect(container.querySelector('[role="alert"]')).toBeNull();
		await setValue("Repository base URL", "https://ghe.example");
		await setValue("Jira authentication", "basic");
		await setValue("Jira username or email", "test@example.com");
		expect(button("Save token").disabled).toBe(true);
		expect(text()).toContain("Save integrations before changing the token.");
		await click("Save integrations");
		expect(mock.saveSettings).toHaveBeenCalledWith({
			settings: {
				repoHost: { kind: "github", baseUrl: "https://ghe.example" },
				jira: { baseUrl: "https://jira.example", authMode: "basic", username: "test@example.com" },
			},
		});
		expect(mock.testConnection).toHaveBeenCalledTimes(1);
		expect(text()).toContain("Integration settings saved.");
	});

	it("shows failed Save and Remove messages alongside the affected token even when it remains marked Saved", async () => {
		const savedRepo = { ...configured, credentials: { repoHost: "saved", jira: "saved" } };
		mock.getSettings.mockResolvedValue(savedRepo);
		mock.setCredential.mockResolvedValue({
			...savedRepo,
			credentialWrite: {
				target: "repo_host",
				status: "failed",
				message: "Could not use the credential store. Your token was not changed.",
			},
		});
		mock.clearCredential.mockResolvedValue({
			...savedRepo,
			credentialWrite: {
				target: "repo_host",
				status: "failed",
				message: "The credential store refused to remove this token.",
			},
		});
		await render(<IntegrationSettingsSection projectId="project" disabled={false} />);
		const repoFieldset = input("Repository token").closest("fieldset");
		const jiraFieldset = input("Jira token").closest("fieldset");
		await setValue("Repository token", "test-replacement");
		await click("Save token");
		expect(repoFieldset?.querySelector('[role="alert"]')?.textContent).toBe(
			"Could not use the credential store. Your token was not changed.",
		);
		expect(input("Repository token").value).toBe("");
		await click("Remove token");
		expect(repoFieldset?.querySelector('[role="alert"]')?.textContent).toBe(
			"The credential store refused to remove this token.",
		);
		expect(repoFieldset?.textContent).toContain("Saved");
		expect(jiraFieldset?.querySelector('[role="alert"]')).toBeNull();
	});

	it("puts URL errors beside the affected fields and allows HTTP only for loopback", async () => {
		mock.getSettings.mockResolvedValue(configured);
		mock.saveSettings.mockImplementation(async ({ settings }) => ({ ...configured, settings }));
		await render(<IntegrationSettingsSection projectId="project" disabled={false} />);
		await setValue("Repository base URL", "http://github.example");
		await setValue("Jira base URL", "https://jira.example?secret=test");
		await click("Save integrations");
		expect(mock.saveSettings).not.toHaveBeenCalled();
		const errorFor = (label: string) => document.getElementById(input(label).getAttribute("aria-describedby") ?? "");
		const repoError = errorFor("Repository base URL");
		const jiraError = errorFor("Jira base URL");
		expect(repoError?.textContent).toContain("Use HTTPS");
		expect(jiraError?.textContent).toContain("without credentials, a query, or a fragment");
		expect(repoError?.classList.contains("text-readable-status-red")).toBe(true);
		expect(jiraError?.classList.contains("text-readable-status-red")).toBe(true);
		await setValue("Repository base URL", "http://127.6.7.8:9000");
		await setValue("Jira base URL", "http://[::1]:9001/jira");
		await setValue("Jira authentication", "basic");
		await click("Save integrations");
		expect(mock.saveSettings).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(input("Jira username or email"));
		expect(errorFor("Jira username or email")?.textContent).toContain("Enter the Jira account email or username");
		await setValue("Jira username or email", "synthetic@example.com");
		await click("Save integrations");
		expect(mock.saveSettings).toHaveBeenCalledOnce();
		expect(errorFor("Repository base URL")).toBeNull();
		expect(errorFor("Jira base URL")).toBeNull();
	});

	it("distinguishes an unavailable credential store from a missing token", async () => {
		mock.getSettings.mockResolvedValue({
			...configured,
			credentialStoreAvailable: false,
			credentials: { repoHost: "missing", jira: "unavailable" },
		});
		await render(<IntegrationSettingsSection projectId="project" disabled={false} />);
		expect(text()).toContain("Missing");
		expect(text()).toContain("Credential store unavailable");
		expect(input("Jira token")).toMatchObject({ disabled: true, value: "" });
	});
});
