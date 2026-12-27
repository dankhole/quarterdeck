import type { RuntimeProjectIntegrationSettingsResponse } from "@runtime-contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntegrationSettingsSection } from "./integration-settings-section";

const { getSettings, testConnection, clearCredential } = vi.hoisted(() => ({
	getSettings: vi.fn(),
	testConnection: vi.fn(),
	clearCredential: vi.fn(),
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		integrations: {
			getSettings: { query: getSettings },
			testConnection: { mutate: testConnection },
			clearCredential: { mutate: clearCredential },
		},
	}),
}));

const settings = {
	settings: {
		repoHost: { kind: "github", baseUrl: "https://github.example.com" },
		jira: { authMode: "bearer", baseUrl: "https://jira.example.com", username: null },
	},
	credentials: { repoHost: "saved", jira: "missing" },
	credentialStoreAvailable: true,
} satisfies RuntimeProjectIntegrationSettingsResponse;

describe("IntegrationSettingsSection", () => {
	let root: Root;
	let container: HTMLDivElement;
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		getSettings.mockReset().mockResolvedValue(settings);
		testConnection.mockReset();
		clearCredential.mockReset();
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	it("keeps picker names visible and focuses the conditional Jira field with its error", async () => {
		await act(async () => root.render(<IntegrationSettingsSection projectId="p" disabled={false} />));
		const [host, auth] = container.querySelectorAll("select");
		if (!host || !auth) throw new Error("Expected both integration pickers");
		expect(host.labels?.[0]?.textContent).toBe("Repository host");
		expect(auth.labels?.[0]?.textContent).toBe("Jira authentication");
		for (const picker of [host, auth]) {
			expect(picker.labels).toHaveLength(1);
			expect(picker.closest(".kb-floating-picker")?.querySelector(".kb-floating-label")).toBe(picker.labels?.[0]);
		}
		act(() => {
			auth.value = "basic";
			auth.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const user = container.querySelector<HTMLInputElement>('input[id$="-jira-username"]')!;
		expect(user.labels?.[0]?.textContent).toBe("Jira username or email");
		act(() => container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
		expect(document.activeElement).toBe(user);
		expect(user.getAttribute("aria-invalid")).toBe("true");
		expect(document.getElementById(user.getAttribute("aria-describedby")!)?.textContent).toContain(
			"basic authentication",
		);
	});

	it("links validation feedback to the token without losing status or storage guidance", async () => {
		await act(async () => root.render(<IntegrationSettingsSection projectId="p" disabled={false} />));
		const token = container.querySelector<HTMLInputElement>('input[type="password"]')!;
		const save = token.closest("fieldset")!.querySelector("button")!;
		const guidance = token.getAttribute("aria-describedby");
		token.value = "invalid example";
		save.focus();
		act(() => save.click());
		expect(document.activeElement).toBe(token);
		expect(token.value).toBe("");
		expect(token.getAttribute("aria-invalid")).toBe("true");
		const descriptions = token
			.getAttribute("aria-describedby")
			?.split(" ")
			.map((id) => document.getElementById(id)?.textContent);
		expect(descriptions).toEqual([
			"Saved",
			expect.stringContaining("keychain"),
			expect.stringContaining("without spaces"),
		]);
		token.value = "replacement";
		act(() => {
			token.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(token.getAttribute("aria-invalid")).toBe("false");
		expect(token.getAttribute("aria-describedby")).toBe(guidance);
		expect(container.querySelector('[role="alert"]')).toBeNull();
		expect(token.value).toBe("replacement");
	});

	it("keeps credential operation failures separate from local token validation", async () => {
		clearCredential.mockRejectedValue(new Error("Unavailable"));
		await act(async () => root.render(<IntegrationSettingsSection projectId="p" disabled={false} />));
		const token = container.querySelector<HTMLInputElement>('input[type="password"]')!;
		const buttons = [...token.closest("fieldset")!.querySelectorAll("button")];
		await act(async () => buttons.find((button) => button.textContent === "Remove token")!.click());
		const error = container.querySelector('[role="alert"]')!;
		expect(error.textContent).toContain("Could not confirm the token was removed");
		expect(token.getAttribute("aria-invalid")).toBe("false");
		token.value = "invalid example";
		act(() => buttons.find((button) => button.textContent === "Save token")!.click());
		expect(error.textContent).toContain("without spaces");
		token.value = "replacement";
		act(() => {
			token.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(token.getAttribute("aria-invalid")).toBe("false");
		expect(token.getAttribute("aria-describedby")?.split(" ")).toContain(error.id);
		expect(error.textContent).toContain("Could not confirm the token was removed");
	});

	it("keeps credentials and connection testing together, announcing the result with the token state", async () => {
		testConnection.mockResolvedValue({ outcome: "ok", account: "example-user", message: null, checkedAt: 1 });
		await act(async () => root.render(<IntegrationSettingsSection projectId="p" disabled={false} />));
		const [repository, jira] = container.querySelectorAll("fieldset");
		expect(repository?.querySelector("legend")?.textContent).toBe("Pull requests and checks");
		expect(jira?.querySelector("legend")?.textContent).toBe("Jira issues");
		const repoToken = repository?.querySelector<HTMLInputElement>('input[type="password"]');
		const jiraToken = jira?.querySelector<HTMLInputElement>('input[type="password"]');
		if (!repoToken || !jiraToken) throw new Error("Expected a token field for each configured host");
		expect(repoToken.value).toBe("");
		expect(repoToken.labels?.[0]?.textContent).toBe("Repository token");
		expect(jiraToken.labels?.[0]?.textContent).toBe("Jira token");
		expect(repoToken.autocomplete).toBe("new-password");
		for (const token of [repoToken, jiraToken]) {
			expect(token.closest(".kb-floating-field")?.parentElement?.classList.contains("items-end")).toBe(true);
		}
		const repoButtons = [...repoToken.closest(".kb-floating-field")!.parentElement!.querySelectorAll("button")];
		expect(repoButtons.map((b) => b.textContent)).toEqual(["Save token", "Remove token", "Test connection"]);
		expect(
			[...jiraToken.closest(".kb-floating-field")!.parentElement!.querySelectorAll("button")].map(
				(b) => b.textContent,
			),
		).toEqual(["Save token", "Test connection"]);
		const statusId = repoToken.getAttribute("aria-describedby")?.split(" ")[0] ?? "";
		const status = document.getElementById(statusId);
		expect(status?.getAttribute("role")).toBe("status");
		expect(status?.textContent).toBe("Saved");
		await act(async () => repoButtons[2]?.click());
		expect(testConnection).toHaveBeenCalledExactlyOnceWith({ target: "repo_host" });
		expect(status?.textContent).toBe("Saved · Connected as example-user");
		expect(jira?.querySelector('[role="status"]')?.textContent).toBe("Missing");
	});
});
