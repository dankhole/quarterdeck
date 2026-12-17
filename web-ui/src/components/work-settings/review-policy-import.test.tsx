import { createWorkReviewPolicy, type WorkGitHostConnection, type WorkWatch, workWatchSchema } from "@runtime-contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewPolicyImport } from "./review-policy-import";

const host: WorkGitHostConnection = {
	id: "test-server",
	provider: "bitbucket_server",
	baseUrl: "https://git.example.test",
	username: "existing-user",
};
const watch = workWatchSchema.parse({
	pullRequests: { repositories: [{ hostId: host.id, namespace: "TEAM", repo: "retiring" }] },
}).pullRequests;

let root: Root;
let container: HTMLDivElement;
const onShowProfileSave = vi.fn();
const onChange = vi.fn<(value: WorkWatch["pullRequests"]) => void>();

function render(value = watch, connection = host) {
	return act(async () =>
		root.render(
			<ReviewPolicyImport
				host={connection}
				value={value}
				onChange={onChange}
				onShowProfileSave={onShowProfileSave}
			/>,
		),
	);
}

function button(label: string) {
	return [...container.querySelectorAll("button")].find((control) => control.textContent?.trim() === label);
}

async function click(label: string) {
	const control = button(label);
	expect(control, label).toBeDefined();
	await act(async () => control?.click());
}

function file(syntax: string, name = "scope.md") {
	const content = new TextEncoder().encode(syntax);
	return new File([content], name);
}

async function select(label: string, selected: File) {
	const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
	if (!input) throw new Error(`No file picker for ${label}`);
	Object.defineProperty(input, "files", { configurable: true, value: [selected] });
	await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	onChange.mockReset();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

describe("ReviewPolicyImport", () => {
	it("previews destructive scope changes and only updates the draft when explicitly applied", async () => {
		await render();
		expect(button("Preview import")?.disabled).toBe(true);
		await select("Repository list", file("- [x] `TEAM/replacement`"));
		await select("Dashboard settings JSON", file('{"username":"ignore-me","excludeDNM":false}', "settings.json"));
		expect(onChange).not.toHaveBeenCalled();
		await click("Preview import");
		expect(container.textContent).toContain("1 repository to watch");
		expect(container.textContent).toContain("1 removed");
		expect(container.textContent).not.toContain("ignore-me");
		expect(onChange).not.toHaveBeenCalled();
		await click("Apply to draft");
		expect(onChange).toHaveBeenCalledExactlyOnceWith({
			...watch,
			repositories: [
				{ hostId: host.id, namespace: "TEAM", repo: "replacement", projectId: null, autoReview: false },
			],
			reviewPolicies: [expect.objectContaining({ hostId: host.id, mode: "eligible", excludeDoNotMerge: false })],
		});
		const draft = onChange.mock.calls[0]?.[0];
		await render(draft);
		expect(container.textContent).toContain("Save the Work profile");
		expect(button("Apply to draft")).toBeUndefined();
		await click("Go to Save profile");
		expect(onShowProfileSave).toHaveBeenCalledOnce();
		await render(structuredClone(draft));
		expect(button("Go to Save profile")).toBeUndefined();
	});

	it("invalidates a preview after draft, host or file changes and warns when settings are absent", async () => {
		await render();
		await select("Repository list", file("- [ ] `TEAM/retiring`"));
		await click("Preview import");
		expect(container.textContent).toContain("No repositories will be watched");
		expect(container.textContent).toContain("neutral policy defaults");
		const edited = { ...watch, includeDrafts: !watch.includeDrafts };
		await render(edited);
		expect(container.textContent).toContain("The host or draft changed");
		expect(button("Apply to draft")).toBeUndefined();
		await click("Preview import");
		await render(edited, { ...host, baseUrl: "https://other.example.test" });
		expect(button("Apply to draft")).toBeUndefined();
		await click("Preview import");
		await select("Dashboard settings JSON", file("malformed", "settings.json"));
		expect(button("Apply to draft")).toBeUndefined();
		await click("Preview import");
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("valid JSON object");
		await click("Remove settings file");
		await click("Preview import");
		expect(button("Apply to draft")).toBeDefined();
		expect(onChange).not.toHaveBeenCalled();
	});

	it("previews and applies the same legacy term choices, including unchecking a term", async () => {
		await render();
		await select("Repository list", file("- [x] `TEAM/replacement`"));
		await select(
			"Dashboard settings JSON",
			file(
				JSON.stringify({
					excludedTerms: ["multi", "pair"],
					singlesRepos: ["TEAM/exception"],
				}),
				"settings.json",
			),
		);
		await click("Preview import");
		expect(container.textContent).toContain("The dashboard rejects extra fields");
		expect(container.textContent).toContain("Only checked terms skip these repositories: TEAM/exception.");
		const term = (label: string) => {
			const control = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
				(input) => input.labels?.[0]?.textContent === label,
			);
			if (!control) throw new Error(`No checkbox for ${label}`);
			return control;
		};
		expect(term("multi").checked).toBe(false);
		await act(async () => term("multi").click());
		await act(async () => term("pair").click());
		await act(async () => term("pair").click());
		expect(container.textContent).toContain("multi (substring) — except TEAM/exception");
		expect(container.textContent).toContain("pair (whole word)");
		expect(onChange).not.toHaveBeenCalled();
		await click("Apply to draft");
		expect(onChange).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				reviewPolicies: [
					expect.objectContaining({
						terms: [
							{ term: "multi", match: "substring", exceptRepositories: ["TEAM/exception"] },
							{ term: "pair", match: "word", exceptRepositories: [] },
						],
					}),
				],
			}),
		);
	});

	it("previews a trusted current policy as unchanged on scope-only import and new fallback as advisory", async () => {
		const policy = {
			...createWorkReviewPolicy(host.id),
			mode: "assigned" as const,
			codeOwnersRepositories: ["TEAM/replacement"],
			codeOwnersBot: "old-helper",
			trustCodeOwnersFallback: true,
		};
		await render({ ...watch, reviewPolicies: [policy] });
		await select("Repository list", file("- [x] `TEAM/replacement`"));
		await click("Preview import");
		expect(container.textContent).toContain("the current review policy stays as is");
		expect(container.textContent).toContain("Code Owners fallback (confirmed): old-helper");
		expect(container.textContent).not.toContain("neutral policy defaults");
		await select(
			"Dashboard settings JSON",
			file(
				JSON.stringify({
					excludedTerms: ["multi"],
					compoundTerms: ["multi"],
					codeOwnersRepositories: ["TEAM/replacement"],
					codeOwnersBot: "new-helper",
				}),
				"settings-copy.json",
			),
		);
		await click("Preview import");
		expect(container.textContent).not.toContain("Match inside words");
		expect(container.textContent).toContain("multi (substring)");
		expect(container.textContent).toContain("Code Owners report evidence is advisory");
		await click("Apply to draft");
		expect(onChange).toHaveBeenCalledOnce();
		expect(onChange.mock.calls[0]?.[0].reviewPolicies?.[0]?.trustCodeOwnersFallback).not.toBe(true);
	});

	it("discards a slow read if a different file is selected before it finishes", async () => {
		const slow = file("- [x] `TEAM/slow`");
		const buffer = await slow.arrayBuffer();
		let unblock = () => {};
		const delay = new Promise<void>((resolve) => {
			unblock = resolve;
		});
		vi.spyOn(slow, "arrayBuffer").mockImplementationOnce(async () => {
			await delay;
			return buffer;
		});
		await render();
		await select("Repository list", slow);
		await click("Preview import");
		expect(button("Reading files…")?.disabled).toBe(true);
		await select("Repository list", file("- [x] `TEAM/fast`"));
		await click("Preview import");
		await act(async () => unblock());
		await click("Apply to draft");
		expect(onChange).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				repositories: [expect.objectContaining({ repo: "fast" })],
			}),
		);
	});
});
