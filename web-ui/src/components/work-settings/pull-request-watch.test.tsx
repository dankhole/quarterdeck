import { createWorkReviewPolicy, type WorkProfileSettings, workProfileResponseSchema } from "@runtime-contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProfileEditor } from "./profile-editor";

const rpc = vi.hoisted(() => ({ getProfile: vi.fn(), saveProfile: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		work: { getProfile: { query: rpc.getProfile }, saveProfile: { mutate: rpc.saveProfile } },
	}),
}));

const response = workProfileResponseSchema.parse({
	profile: {
		id: "profile",
		name: "Example",
		createdAt: 1,
		updatedAt: 2,
		connections: {
			gitHosts: [
				{ id: "alpha", provider: "bitbucket_server", baseUrl: "https://one.example.com", username: "alice" },
				{ id: "beta", provider: "bitbucket_server", baseUrl: "https://two.example.com", username: "alice" },
				{ id: "github", provider: "github", baseUrl: "https://github.example.com", username: "alice" },
			],
		},
		watch: { pullRequests: { reviewPolicies: [createWorkReviewPolicy("alpha")] } },
	},
	credentials: [],
	health: [],
});

let root: Root;
let container: HTMLElement;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.resetAllMocks();
	rpc.getProfile.mockResolvedValue(response);
	rpc.saveProfile.mockImplementation(async ({ profile }: { profile: WorkProfileSettings }) => ({
		...response,
		profile: { ...profile, updatedAt: 3 },
	}));
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

async function renderEditor() {
	await act(async () =>
		root.render(
			<ProfileEditor
				profileId="profile"
				projects={[]}
				agentContext={{ agents: [], projectId: null }}
				disabled={false}
				active
				run={(operation) => operation()}
				onDirtyChange={() => {}}
				onSetActive={async () => {}}
				onExport={async () => {}}
				onDelete={() => {}}
			/>,
		),
	);
}

function field(label: string, scope: ParentNode = container) {
	const control = [...scope.querySelectorAll("label")].find((node) => node.textContent?.trim() === label)?.control;
	if (!control) throw new Error(`Missing field: ${label}`);
	return control;
}

async function enter(control: HTMLElement, value: string) {
	await act(async () => {
		if (control instanceof HTMLSelectElement) {
			control.value = value;
			control.dispatchEvent(new Event("change", { bubbles: true }));
		} else {
			const prototype =
				control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
			Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(control, value);
			control.dispatchEvent(new Event("input", { bubbles: true }));
		}
	});
}

async function click(text: string, target: "button" | "summary" = "button", scope: ParentNode = container) {
	const element = [...scope.querySelectorAll<HTMLElement>(target)].find((node) => node.textContent?.trim() === text);
	if (!element) throw new Error(`Missing ${target}: ${text}`);
	await act(async () => element.click());
}

const savedProfile = () => rpc.saveProfile.mock.lastCall?.[0]?.profile as WorkProfileSettings | undefined;

describe("Pull request watch settings", () => {
	it("clears a reverted mode edit without discarding unrelated profile changes", async () => {
		await renderEditor();
		await click("What to watch", "summary");
		const mode = field("Find pull requests to review");
		await enter(mode, "assigned");
		expect(container.textContent).toContain("Save profile");
		await enter(mode, "eligible");
		expect(container.textContent).not.toContain("Save profile");
		await enter(field("Profile name"), "Updated name");
		await enter(mode, "assigned");
		await enter(mode, "eligible");
		await click("Save profile");
		expect(savedProfile()?.name).toBe("Updated name");
	});

	it("selects a Bitbucket host for import even without a policy and keeps policy edits scoped to that host", async () => {
		await renderEditor();
		await click("What to watch", "summary");
		const host = field("Bitbucket host");
		if (!(host instanceof HTMLSelectElement)) throw new Error("Missing Bitbucket host selector");
		expect([...host.options].map(({ value }) => value)).toEqual(["alpha", "beta"]);
		expect(host.options[0]?.text).toContain("Policy on");
		expect(host.options[1]?.text).not.toContain("Policy on");
		await enter(host, "beta");
		const toggle = field("Use a review policy for this host");
		expect(toggle).toHaveProperty("checked", false);
		await click("Import dashboard settings", "summary");
		expect(container.textContent).toContain("Only checked repositories will be tracked on this host.");
		await act(async () => toggle.click());
		expect(host.options[1]?.text).toContain("Policy on");
		await enter(field("Find pull requests to review"), "assigned");
		await act(async () => field("Draft pull requests").click());
		await click("Excluded terms (0)", "summary");
		await click("Add excluded term");
		await enter(field("Term"), "sample");
		await enter(field("Match"), "word");
		await enter(field("Repository exceptions"), "invalid");
		await click("Save profile");
		expect(rpc.saveProfile).not.toHaveBeenCalled();
		expect(container.textContent).toContain("Git host 2 — Term 1: repository exceptions");
		await enter(field("Repository exceptions"), " Team/demo \n");
		await click("Save profile");
		expect(savedProfile()?.watch.pullRequests.reviewPolicies).toEqual([
			createWorkReviewPolicy("alpha"),
			{
				...createWorkReviewPolicy("beta"),
				mode: "assigned",
				excludeDrafts: false,
				terms: [{ term: "sample", match: "word", exceptRepositories: ["Team/demo"] }],
			},
		]);
		expect(field("Bitbucket host")).toHaveProperty("value", "beta");
		expect(field("Find pull requests to review")).toHaveProperty("value", "assigned");
		await act(async () => field("Use a review policy for this host").click());
		await click("Save profile");
		expect(savedProfile()?.watch.pullRequests.reviewPolicies).toEqual([createWorkReviewPolicy("alpha")]);
	});

	it("restores a disabled policy’s unsaved edits only for its host, until saved off", async () => {
		await renderEditor();
		await click("What to watch", "summary");
		await enter(field("Find pull requests to review"), "assigned");
		await click("Excluded terms (0)", "summary");
		await click("Add excluded term");
		await enter(field("Term"), "first draft");
		await enter(field("Repository exceptions"), "Team/demo");
		const toggle = () => act(async () => field("Use a review policy for this host").click());
		await toggle();
		await enter(field("Bitbucket host"), "beta");
		await toggle();
		expect(field("Find pull requests to review")).toHaveProperty("value", "eligible");
		await click("Excluded terms (0)", "summary");
		await click("Add excluded term");
		await enter(field("Term"), "second draft");
		await toggle();
		await enter(field("Bitbucket host"), "alpha");
		await toggle();
		expect(field("Find pull requests to review")).toHaveProperty("value", "assigned");
		await click("Excluded terms (1)", "summary");
		expect(field("Term")).toHaveProperty("value", "first draft");
		expect(field("Repository exceptions")).toHaveProperty("value", "Team/demo");
		await toggle();
		await enter(field("Bitbucket host"), "beta");
		await toggle();
		await click("Excluded terms (1)", "summary");
		expect(field("Term")).toHaveProperty("value", "second draft");
		await click("Save profile");
		expect(savedProfile()?.watch.pullRequests.reviewPolicies?.map(({ hostId }) => hostId)).toEqual(["beta"]);
		await enter(field("Bitbucket host"), "alpha");
		await toggle();
		expect(field("Find pull requests to review")).toHaveProperty("value", "eligible");
		await click("Save profile");
		expect(savedProfile()?.watch.pullRequests.reviewPolicies).toContainEqual(createWorkReviewPolicy("alpha"));
	});

	it("clears disabled policy edits on discard", async () => {
		await renderEditor();
		await click("What to watch", "summary");
		await enter(field("Bitbucket host"), "beta");
		const toggle = () => act(async () => field("Use a review policy for this host").click());
		await toggle();
		await enter(field("Find pull requests to review"), "assigned");
		await toggle();
		await click("Discard profile edits");
		await click("What to watch", "summary");
		await enter(field("Bitbucket host"), "beta");
		expect(field("Use a review policy for this host")).toHaveProperty("checked", false);
		await toggle();
		expect(field("Find pull requests to review")).toHaveProperty("value", "eligible");
	});

	it("requires explicit trust for configured Code Owners evidence and revokes it after configuration changes", async () => {
		await renderEditor();
		await click("What to watch", "summary");
		await click("CODEOWNERS fallback", "summary");
		const trust = field("Use Code Owners counts to decide review eligibility");
		const repositories = field("CODEOWNERS repositories");
		const bot = field("CODEOWNERS bot username");
		expect(trust).toHaveProperty("disabled", true);
		await enter(repositories, "Team/demo");
		expect(trust).toHaveProperty("disabled", true);
		await enter(bot, "not a username");
		expect(trust).toHaveProperty("disabled", true);
		await enter(bot, "review-bot");
		expect(trust).toHaveProperty("disabled", false);
		expect(trust).toHaveProperty("checked", false);
		await act(async () => trust.click());
		await click("Save profile");
		expect(savedProfile()?.watch.pullRequests.reviewPolicies?.[0]?.trustCodeOwnersFallback).toBe(true);
		await enter(repositories, "Team/demo\nTeam/ops");
		expect(trust).toHaveProperty("checked", false);
		await act(async () => trust.click());
		await enter(bot, "another-bot");
		expect(trust).toHaveProperty("checked", false);
		await click("Save profile");
		expect(savedProfile()?.watch.pullRequests.reviewPolicies?.[0]).toMatchObject({
			codeOwnersRepositories: ["Team/demo", "Team/ops"],
			codeOwnersBot: "another-bot",
			trustCodeOwnersFallback: false,
		});
	});

	it("keeps the selected policy on a new host after Save assigns the host a runtime ID", async () => {
		await renderEditor();
		await click("Connections", "summary");
		await click("Add Git host");
		const newHost = container.querySelector('[aria-label="Git host 4 · GitHub"]');
		if (!newHost) throw new Error("Missing new host settings");
		await enter(field("Git provider", newHost), "bitbucket_server");
		await enter(field("Git host URL", newHost), "https://new.example.com");
		await click("What to watch", "summary");
		const select = field("Bitbucket host");
		if (!(select instanceof HTMLSelectElement) || !select.options[2]) throw new Error("Missing new Bitbucket host");
		const draftId = select.options[2].value;
		await enter(select, draftId);
		await act(async () => field("Use a review policy for this host").click());
		rpc.saveProfile.mockImplementationOnce(async ({ profile }: { profile: WorkProfileSettings }) => ({
			...response,
			profile: {
				...profile,
				updatedAt: 3,
				connections: {
					...profile.connections,
					gitHosts: profile.connections.gitHosts.map((host) =>
						host.id === draftId ? { ...host, id: "issued" } : host,
					),
				},
				watch: {
					...profile.watch,
					pullRequests: {
						...profile.watch.pullRequests,
						reviewPolicies: profile.watch.pullRequests.reviewPolicies?.map((policy) =>
							policy.hostId === draftId ? { ...policy, hostId: "issued" } : policy,
						),
					},
				},
			},
		}));
		await click("Save profile");
		expect(savedProfile()?.watch.pullRequests.reviewPolicies).toContainEqual(createWorkReviewPolicy(draftId));
		expect(field("Bitbucket host")).toHaveProperty("value", "issued");
		expect(field("Use a review policy for this host")).toHaveProperty("checked", true);
		await act(async () => field("Draft pull requests").click());
		await click("Save profile");
		expect(savedProfile()?.watch.pullRequests.reviewPolicies).toContainEqual({
			...createWorkReviewPolicy("issued"),
			excludeDrafts: false,
		});
	});

	it("removes the deleted host’s review policy in the same profile draft", async () => {
		await renderEditor();
		await click("Connections", "summary");
		const host = [...container.querySelectorAll<HTMLElement>("details")].find((node) =>
			node.querySelector(":scope > summary")?.textContent?.includes("Git host 1"),
		);
		if (!host) throw new Error("Missing Git host settings");
		await click("Git host 1 · Bitbucket Server / Data Center", "summary", host);
		await click("Remove Git host", "button", host);
		await click("Save profile");
		expect(rpc.saveProfile).toHaveBeenCalledOnce();
		expect(savedProfile()?.connections.gitHosts.map(({ id }) => id)).toEqual(["beta", "github"]);
		expect(savedProfile()?.watch.pullRequests.reviewPolicies).toBeUndefined();
	});

	it("finds and edits a repository in a long watch list without opening every row", async () => {
		const profile = structuredClone(response.profile);
		profile.watch.pullRequests.repositories = Array.from({ length: 28 }, (_, index) => ({
			hostId: "beta",
			namespace: "Team",
			repo: `service-${index + 1}`,
			projectId: null,
			autoReview: false,
		}));
		rpc.getProfile.mockResolvedValue({ ...response, profile });
		await renderEditor();
		await click("What to watch", "summary");
		const rows = container.querySelector('[aria-label="Tracked repositories"]');
		if (!rows) throw new Error("Missing repository list");
		expect(rows.querySelectorAll("li")).toHaveLength(28);
		await enter(field("Find a tracked repository"), "SERVICE-27");
		expect(rows.querySelectorAll("li")).toHaveLength(1);
		await act(async () => rows.querySelector("button")?.click());
		await enter(field("Repository name"), "renamed");
		expect(field("Repository name")).toHaveProperty("value", "renamed");
		await click("Save profile");
		expect(savedProfile()?.watch.pullRequests.repositories).toHaveLength(28);
		expect(savedProfile()?.watch.pullRequests.repositories[26]).toMatchObject({ repo: "renamed", autoReview: false });
	});
});
