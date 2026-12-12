import type { RuntimePullRequestLinkPreviewResponse } from "@runtime-contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LinkTaskDialog } from "./link-task-dialog";

const previewPullRequest = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ integrations: { previewPullRequestLink: { mutate: previewPullRequest } } }),
}));

describe("LinkTaskDialog", () => {
	let root: Root;
	let container: HTMLDivElement;
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		previewPullRequest.mockReset();
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	it("focuses the URL, previews it, then offers the link action in the wider dialog", async () => {
		const url = "https://bitbucket.example.com/projects/SHOP/repos/storefront/pull-requests/482";
		const result = {
			valid: true,
			link: {
				url,
				provider: "bitbucket_server",
				host: "bitbucket.example.com",
				namespace: "SHOP",
				repo: "storefront",
				number: 482,
			},
			tracked: false,
			outcome: "not_configured",
			message: null,
			preview: null,
		} satisfies RuntimePullRequestLinkPreviewResponse;
		previewPullRequest.mockResolvedValue(result);
		const onConfirm = vi.fn();
		await act(async () =>
			root.render(
				<LinkTaskDialog
					projectId="p"
					kind="pull_request"
					replacing={false}
					onConfirm={onConfirm}
					onClose={vi.fn()}
				/>,
			),
		);
		const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
		const input = dialog.querySelector("input")!;
		const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
		expect(dialog.style.maxWidth).toContain("680px");
		expect(document.activeElement).toBe(input);
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, url);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(submit.textContent).toBe("Preview link");
		await act(async () => submit.click());
		expect(onConfirm).not.toHaveBeenCalled();
		expect(dialog.querySelector('[role="status"]')?.textContent).toContain(url);
		expect(submit.textContent).toBe("Link pull request");
		await act(async () => submit.click());
		expect(onConfirm).toHaveBeenCalledExactlyOnceWith({
			kind: "pull_request",
			value: expect.objectContaining({ url }),
		});
	});
});
