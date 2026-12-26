import type { RuntimeProjectIntegrationSettingsResponse } from "@runtime-contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntegrationSettingsSection } from "./integration-settings-section";

const { getSettings, testConnection } = vi.hoisted(() => ({ getSettings: vi.fn(), testConnection: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		integrations: { getSettings: { query: getSettings }, testConnection: { mutate: testConnection } },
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
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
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
