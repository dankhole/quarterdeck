import { workProfileResponseSchema, workStateResponseSchema } from "@runtime-contract";
import type { RuntimeAppRouter } from "@runtime-trpc";
import { TRPCClientError } from "@trpc/client";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSettingsCategory } from "@/components/settings/settings-navigation";
import { useAppDialogs } from "@/hooks/app/use-app-dialogs";
import {
	buildSettingsSaveRequest,
	getChangedSettingsScopes,
	resolveInitialValues,
} from "@/hooks/settings/settings-form";
import { useWorkProfile, useWorkState } from "@/hooks/work/work-queries";
import { refreshWorkState } from "@/hooks/work/work-state";
import { WorkSettingsSection } from "./work-settings-section";

const rpc = vi.hoisted(() => ({
	getState: vi.fn(),
	getProfile: vi.fn(),
	setActiveProfile: vi.fn(),
	setProfilePaused: vi.fn(),
	saveProfile: vi.fn(),
	setCredential: vi.fn(),
	testConnection: vi.fn(),
	deleteProfile: vi.fn(),
	deleteAllData: vi.fn(),
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		work: {
			getState: { query: rpc.getState },
			getProfile: { query: rpc.getProfile },
			setActiveProfile: { mutate: rpc.setActiveProfile },
			setProfilePaused: { mutate: rpc.setProfilePaused },
			saveProfile: { mutate: rpc.saveProfile },
			setCredential: { mutate: rpc.setCredential },
			testConnection: { mutate: rpc.testConnection },
			deleteProfile: { mutate: rpc.deleteProfile },
			deleteAllData: { mutate: rpc.deleteAllData },
		},
	}),
}));

const emptyState = workStateResponseSchema.parse({ enabled: false, activeProfileId: null, profiles: [] });
const state = workStateResponseSchema.parse({
	...emptyState,
	activeProfileId: "acme",
	profiles: [{ id: "acme", name: "ACME", paused: false, needsYouCount: 0 }],
});
const response = workProfileResponseSchema.parse({
	profile: {
		id: "acme",
		name: "ACME",
		createdAt: 1,
		updatedAt: 2,
		connections: { gitHosts: [{ id: "git", provider: "github", baseUrl: "https://example.com", username: "alice" }] },
	},
	credentials: [{ slot: "git_host:git", status: "missing" }],
	health: [],
});
const credentialSaved = {
	...response,
	credentials: [{ slot: "git_host:git", status: "saved", message: null }],
} as const;
const initial = resolveInitialValues(null);
const mockError = (code: "NOT_FOUND" | "CONFLICT", status: number) =>
	TRPCClientError.from<RuntimeAppRouter>({
		error: { code: code === "CONFLICT" ? -32009 : -32004, message: code, data: { code, httpStatus: status } },
	});

function InboxProbe() {
	const work = useWorkState(true);
	const profile = useWorkProfile("acme");
	return (
		<p data-inbox>
			{work.state?.profiles[0]?.name} / {profile.data?.profile.name}
		</p>
	);
}

function Harness({
	onSave = () => {},
	monitorInbox = false,
	initialProfileId,
}: {
	onSave?: (value: ReturnType<typeof buildSettingsSaveRequest>) => void;
	monitorInbox?: boolean;
	initialProfileId?: string;
}) {
	const [fields, setFields] = useState(initial);
	return (
		<>
			{monitorInbox && <InboxProbe />}
			<WorkSettingsSection
				fields={fields}
				initialProfileId={initialProfileId}
				setField={(key, value) => setFields((previous) => ({ ...previous, [key]: value }))}
				disabled={false}
				agents={[]}
				projects={[]}
				onDirtyChange={() => {}}
			/>
			<button
				type="button"
				disabled={!getChangedSettingsScopes(fields, initial).length}
				onClick={() => onSave(buildSettingsSaveRequest(fields, initial, false))}
			>
				Save changes
			</button>
		</>
	);
}

function SettingsSessionHarness() {
	const dialog = useAppDialogs({ handleCancelCreateTask: () => {} });
	return (
		<>
			<button type="button" onClick={() => dialog.handleOpenSettings("work", "secondary")}>
				Open settings for Secondary
			</button>
			<button type="button" onClick={() => dialog.handleOpenSettings("work")}>
				Open general Work settings
			</button>
			<button type="button" onClick={dialog.closeSettings}>
				Close Settings
			</button>
			{dialog.isSettingsOpen && <Harness initialProfileId={dialog.settingsInitialWorkProfileId} />}
		</>
	);
}

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
	const element = [...scope.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
	if (!element) throw new Error(`Missing button: ${label}`);
	return element;
}
function input(label: string): HTMLInputElement {
	const control = [...document.querySelectorAll("label")].find((node) => node.textContent?.trim() === label)?.control;
	if (!(control instanceof HTMLInputElement)) throw new Error(`Missing input: ${label}`);
	return control;
}
async function enter(control: HTMLInputElement, value: string) {
	await act(async () => {
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		setter?.call(control, value);
		control.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
async function openSection(title: string) {
	const control = [...document.querySelectorAll("summary")].find((node) => node.textContent?.trim() === title);
	if (!control) throw new Error(`Missing section: ${title}`);
	await act(async () => control.click());
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.resetAllMocks();
	rpc.getState.mockResolvedValue(state);
	rpc.getProfile.mockResolvedValue(response);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

async function renderSettings() {
	await act(async () => root.render(<Harness />));
}

describe("Work settings", () => {
	it("keeps independent profile actions available while the project-bound form is locked", async () => {
		rpc.getProfile.mockResolvedValue({ ...response, profile: { ...response.profile, paused: true } });
		await act(async () =>
			root.render(
				<WorkSettingsSection
					fields={initial}
					setField={vi.fn()}
					disabled
					profileControlsDisabled={false}
					agents={[]}
					projects={[]}
					onDirtyChange={vi.fn()}
				/>,
			),
		);
		expect(container.querySelector('button[role="switch"]:disabled')).not.toBeNull();
		expect(button("Resume profile").disabled).toBe(false);
	});
	it("opens the requested non-active profile and pins the Settings session until closed", async () => {
		rpc.getState.mockResolvedValue({
			...state,
			profiles: [...state.profiles, { id: "secondary", name: "Secondary", paused: true, needsYouCount: 1 }],
		});
		rpc.getProfile.mockImplementation(async ({ profileId }) =>
			profileId === "secondary"
				? { ...response, profile: { ...response.profile, id: "secondary", name: "Secondary", paused: true } }
				: response,
		);
		await act(async () => root.render(<SettingsSessionHarness />));
		await act(async () => button("Open settings for Secondary").click());
		expect(rpc.getProfile).toHaveBeenCalledExactlyOnceWith({ profileId: "secondary" });
		expect(input("Profile name").value).toBe("Secondary");
		expect(button("Resume profile")).toBeDefined();
		expect(button("Set active in Work")).toBeDefined();
		await enter(input("Profile name"), "Unsaved Secondary name");
		await act(async () => button("Open general Work settings").click());
		expect(input("Profile name").value).toBe("Unsaved Secondary name");
		expect(rpc.getProfile).toHaveBeenCalledTimes(1);
		expect(rpc.saveProfile).not.toHaveBeenCalled();

		rpc.getState.mockResolvedValue(state);
		rpc.saveProfile.mockRejectedValue(mockError("NOT_FOUND", 404));
		await act(async () => refreshWorkState());
		await act(async () => button("Save profile").click());
		expect(rpc.saveProfile).toHaveBeenCalledExactlyOnceWith({
			profile: expect.objectContaining({ id: "secondary", name: "Unsaved Secondary name" }),
			expectedUpdatedAt: 2,
		});
		expect(container.textContent).toContain("This Work profile no longer exists. Your edits weren’t saved.");
		expect(input("Profile name").value).toBe("Unsaved Secondary name");

		await act(async () => button("Close Settings").click());
		await act(async () => button("Open general Work settings").click());
		expect(input("Profile name").value).toBe("ACME");
		expect(rpc.getProfile).toHaveBeenLastCalledWith({ profileId: "acme" });
		expect(rpc.setActiveProfile).not.toHaveBeenCalled();
		expect(rpc.setProfilePaused).not.toHaveBeenCalled();
	});

	it("reports a missing requested profile and waits for an explicit selection rather than editing the active one", async () => {
		rpc.getProfile.mockImplementation(async ({ profileId }) => {
			if (profileId === "secondary") throw mockError("NOT_FOUND", 404);
			return response;
		});
		await act(async () => root.render(<Harness initialProfileId="secondary" />));
		expect(container.textContent).toContain("This Work profile no longer exists.");
		expect(rpc.getProfile).toHaveBeenCalledExactlyOnceWith({ profileId: "secondary" });
		expect(container.querySelector('input[maxlength="80"]')).toBeNull();
		const picker = [...container.querySelectorAll("label")].find(
			(node) => node.textContent === "Profile to edit",
		)?.control;
		if (!(picker instanceof HTMLSelectElement)) throw new Error("Missing profile picker");
		await act(async () => {
			picker.value = "acme";
			picker.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(input("Profile name").value).toBe("ACME");
		expect(rpc.getProfile).toHaveBeenLastCalledWith({ profileId: "acme" });
		expect(rpc.setActiveProfile).not.toHaveBeenCalled();
		expect(rpc.setProfilePaused).not.toHaveBeenCalled();
	});
	it("uses a normal global config field when Work is supported but disabled", async () => {
		const save = vi.fn();
		await act(async () => root.render(<Harness onSave={save} />));
		expect(getSettingsCategory("work").scope).toBe("global");
		const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]');
		if (!toggle) throw new Error("Missing Enable Work switch");
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		await act(async () => toggle.click());
		await act(async () => button("Save changes").click());
		expect(save).toHaveBeenCalledWith(expect.objectContaining({ workEnabled: true }));
		expect(getChangedSettingsScopes({ ...initial, workEnabled: true }, initial)).toEqual(["global"]);
		expect(rpc.getProfile).toHaveBeenCalledWith({ profileId: "acme" });
	});

	it("saves the Work desktop notification toggle and selected event kinds on the profile", async () => {
		await renderSettings();
		await openSection("Notifications");
		const toggle = input("Show desktop notifications for Work");
		expect(toggle.checked).toBe(false);
		await act(async () => toggle.click());
		await act(async () => input("Someone asks for my input").click());
		await act(async () => input("A review suggestion is ready").click());
		const notifications = { desktop: true, kinds: ["pr_blocked", "review_ready"] };
		rpc.saveProfile.mockResolvedValue({ ...response, profile: { ...response.profile, notifications } });
		await act(async () => button("Save profile").click());
		expect(rpc.saveProfile).toHaveBeenCalledExactlyOnceWith({
			profile: expect.objectContaining({ notifications }),
			expectedUpdatedAt: 2,
		});
	});

	it("shows imported Outlook IDs before sign-in and keeps disabled feed settings visible for correction", async () => {
		rpc.getProfile.mockResolvedValue(
			workProfileResponseSchema.parse({
				...response,
				profile: {
					...response.profile,
					connections: {
						...response.profile.connections,
						outlook: { tenantId: "example.com", clientId: "acme-outlook" },
					},
				},
				credentials: [{ slot: "outlook", status: "missing" }],
			}),
		);
		await renderSettings();
		await openSection("Connections");
		const tenant = input("Tenant ID or domain");
		expect(tenant.closest("details")?.open).toBe(false);
		await openSection("Outlook mail and calendar");
		expect(tenant.closest("details")?.open).toBe(true);
		expect(input("Git host URL").closest("details")?.open).toBe(false);
		const signIn = button("Sign in with Microsoft");
		expect(tenant.value).toBe("example.com");
		expect(input("Application (client) ID").value).toBe("acme-outlook");
		expect(tenant.compareDocumentPosition(signIn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(
			signIn.compareDocumentPosition(button("Remove Outlook connection")) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(signIn.closest("section")?.querySelector('input[type="password"]')).toBeNull();

		await openSection("What to watch");
		await act(async () => button("Add mail rule").click());
		const from = input("From");
		expect(document.getElementById(from.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
			"Exact address, or @domain. Separate entries with commas.",
		);
		await enter(input("Show meetings within (hours)"), "");
		await act(async () => input("Watch Outlook mail in Messages").click());
		await act(async () => input("Watch Outlook meetings in Calendar").click());
		expect(input("Rule name").closest("details")?.open).toBe(true);
		expect(input("Show meetings within (hours)").closest("details")?.open).toBe(true);
		const solo = input("Skip solo meetings");
		expect(document.getElementById(solo.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
			"Declined invitations are always skipped.",
		);
		expect(input("Skip all-day events").checked).toBe(true);
		expect(input("Skip events shown as free").checked).toBe(true);
	});

	it("uses a Datadog site select and saves the priority for alerts without one", async () => {
		const datadog = workProfileResponseSchema.parse({
			...response,
			profile: {
				...response.profile,
				connections: { ...response.profile.connections, datadog: { site: "datadoghq.com" } },
			},
		});
		rpc.getProfile.mockResolvedValue(datadog);
		await renderSettings();
		await openSection("Connections");
		await openSection("What to watch");
		const select = (label: string) =>
			[...document.querySelectorAll("label")].find((node) => node.textContent === label)?.control;
		expect(select("Datadog site")).toBeInstanceOf(HTMLSelectElement);
		const priority = select("Alerts with no priority");
		if (!(priority instanceof HTMLSelectElement)) throw new Error("Missing unprioritized alert setting");
		expect(priority.value).toBe("needs_you");
		await act(async () => {
			priority.value = "watching";
			priority.dispatchEvent(new Event("change", { bubbles: true }));
		});
		rpc.saveProfile.mockResolvedValue(datadog);
		await act(async () => button("Save profile").click());
		expect(rpc.saveProfile).toHaveBeenCalledExactlyOnceWith({
			profile: expect.objectContaining({
				watch: expect.objectContaining({ datadog: expect.objectContaining({ unprioritized: "watching" }) }),
			}),
			expectedUpdatedAt: 2,
		});
	});

	it("shows and saves a Jira Server username with its token-verification help", async () => {
		const server = {
			...response,
			profile: {
				...response.profile,
				connections: {
					...response.profile.connections,
					jira: { baseUrl: "https://jira.example.com", authKind: "bearer" as const, email: "" },
				},
			},
		};
		rpc.getProfile.mockResolvedValue(server);
		await renderSettings();
		await openSection("Connections");
		const username = input("Jira username");
		expect(username.value).toBe("");
		expect(document.getElementById(username.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
			"Used to confirm the token belongs to you before posting.",
		);
		expect(
			[...document.querySelectorAll("label")].some((label) => label.textContent?.trim() === "Jira account email"),
		).toBe(false);
		const saved = {
			...server,
			profile: {
				...server.profile,
				updatedAt: 3,
				connections: {
					...server.profile.connections,
					jira: { ...server.profile.connections.jira, username: "alice" },
				},
			},
		};
		rpc.saveProfile.mockResolvedValue(saved);
		await enter(username, " alice ");
		await act(async () => button("Save profile").click());
		expect(rpc.saveProfile).toHaveBeenCalledExactlyOnceWith({
			profile: expect.objectContaining({
				connections: expect.objectContaining({ jira: expect.objectContaining({ username: "alice" }) }),
			}),
			expectedUpdatedAt: 2,
		});
	});

	it("shows Jira Cloud email rather than the Server username", async () => {
		rpc.getProfile.mockResolvedValue({
			...response,
			profile: {
				...response.profile,
				connections: {
					...response.profile.connections,
					jira: { baseUrl: "https://jira.example.com", authKind: "cloud_basic", email: "alice@example.com" },
				},
			},
		});
		await renderSettings();
		await openSection("Connections");
		expect(input("Jira account email").value).toBe("alice@example.com");
		expect(
			[...document.querySelectorAll("label")].some((label) => label.textContent?.trim() === "Jira username"),
		).toBe(false);
	});

	it("clears the write-only password input and displays only the reported test identity", async () => {
		rpc.setCredential.mockResolvedValue(credentialSaved);
		rpc.testConnection.mockResolvedValue({ ok: true, identity: "alice", message: "Connected" });
		await renderSettings();
		await openSection("Connections");
		const token = input("Git host token");
		expect(token.type).toBe("password");
		expect(token.value).toBe("");
		await enter(token, "test-token-42");
		await act(async () => button("Save token").click());
		expect(rpc.setCredential).toHaveBeenCalledExactlyOnceWith({
			profileId: "acme",
			slot: "git_host:git",
			secret: "test-token-42",
			expectedProfileUpdatedAt: 2,
		});
		expect(token.value).toBe("");
		expect(container.textContent).toContain("Token saved");
		await act(async () => button("Test connection").click());
		expect(rpc.testConnection).toHaveBeenCalledExactlyOnceWith({ profileId: "acme", slot: "git_host:git" });
		expect(container.textContent).toContain("Connected as alice");
		expect(token.value).toBe("");
		expect(container.innerHTML).not.toContain("test-token-42");
	});

	it("does not show a token included in a transport error", async () => {
		rpc.setCredential.mockRejectedValue(new Error("token-that-must-not-render"));
		await renderSettings();
		await openSection("Connections");
		const token = input("Git host token");
		await enter(token, "token-that-must-not-render");
		await act(async () => button("Save token").click());
		expect(token.value).toBe("");
		expect(container.textContent).toContain("Could not update the token");
		expect(container.innerHTML).not.toContain("token-that-must-not-render");
	});

	it("warns when a saved connection changes and prevents entering a token for the unsaved host", async () => {
		rpc.getProfile.mockResolvedValue(credentialSaved);
		await renderSettings();
		await openSection("Connections");
		await enter(input("Git host URL"), "https://git.example.com");
		expect(container.textContent).toContain("Saving will remove the saved credential");
		expect(input("Git host token").disabled).toBe(true);
		expect(button("Test connection").disabled).toBe(true);
	});

	it("submits the profile's original revision and preserves edits on a conflict until reload", async () => {
		rpc.saveProfile.mockRejectedValue(mockError("CONFLICT", 409));
		await renderSettings();
		await enter(input("Profile name"), "ACME draft");
		await act(async () => button("Save profile").click());
		expect(rpc.saveProfile).toHaveBeenCalledExactlyOnceWith({
			profile: expect.objectContaining({ name: "ACME draft" }),
			expectedUpdatedAt: 2,
		});
		expect(container.textContent).toContain("This Work profile changed elsewhere");
		expect(input("Profile name").value).toBe("ACME draft");
		expect(button("Save profile").disabled).toBe(true);
		rpc.getProfile.mockResolvedValue({
			...response,
			profile: { ...response.profile, name: "ACME latest", updatedAt: 3 },
		});
		await act(async () => button("Discard edits and reload profile").click());
		expect(input("Profile name").value).toBe("ACME latest");
		expect(container.textContent).not.toContain("changed elsewhere");
	});

	it.each([
		{
			open: "Delete profile…",
			action: "Delete profile",
			phrase: "ACME",
			send: rpc.deleteProfile,
			payload: { profileId: "acme", confirmName: "ACME" },
		},
		{
			open: "Delete all Work data…",
			action: "Delete all Work data",
			phrase: "DELETE",
			send: rpc.deleteAllData,
			payload: { confirm: "DELETE" },
		},
	])("requires exact typed confirmation for $action", async ({ open, action, phrase, send, payload }) => {
		rpc.deleteProfile.mockResolvedValue(emptyState);
		rpc.deleteAllData.mockResolvedValue({ ok: true });
		await renderSettings();
		await openSection("Data");
		await act(async () => button(open).click());
		const field = input(`Type ${phrase} to confirm`);
		expect(button(action).disabled).toBe(true);
		await enter(field, phrase.toLowerCase());
		expect(button(action).disabled).toBe(true);
		expect(send).not.toHaveBeenCalled();
		await enter(field, phrase);
		expect(button(action).disabled).toBe(false);
		await act(async () => button(action).click());
		expect(send).toHaveBeenCalledExactlyOnceWith(payload);
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
	});
	it("refreshes state and the affected profile in an already open inbox after saving in Settings", async () => {
		const enabled = { ...state, enabled: true };
		rpc.getState.mockResolvedValue(enabled);
		await act(async () => root.render(<Harness monitorInbox />));
		expect(rpc.getState).toHaveBeenCalledOnce();
		expect(container.querySelector("[data-inbox]")?.textContent).toBe("ACME / ACME");
		const saved = { ...response, profile: { ...response.profile, name: "Renamed", updatedAt: 3 } };
		rpc.saveProfile.mockResolvedValue(saved);
		rpc.getProfile.mockResolvedValue(saved);
		rpc.getState.mockResolvedValue({
			...enabled,
			profiles: [{ id: "acme", name: "Renamed", paused: false, needsYouCount: 0 }],
		});
		await enter(input("Profile name"), "Renamed");
		await act(async () => button("Save profile").click());
		expect(container.querySelector("[data-inbox]")?.textContent).toBe("Renamed / Renamed");
	});

	it("hides controls and does not retry when the Work router is missing", async () => {
		rpc.getState.mockRejectedValue(mockError("NOT_FOUND", 404));
		await renderSettings();
		expect(container.textContent).toContain("Work is not available in this runtime");
		expect(container.querySelector('[role="switch"]')).toBeNull();
		expect(container.textContent).not.toContain("Retry loading Work");
		const profileReads = rpc.getProfile.mock.calls.length;
		await act(async () => root.render(null));
		await renderSettings();
		expect(rpc.getProfile).toHaveBeenCalledTimes(profileReads);
		expect(rpc.getState).toHaveBeenCalledOnce();
	});
});
