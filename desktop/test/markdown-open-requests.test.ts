import { describe, expect, it, vi } from "vitest";
import { MarkdownOpenRequests } from "../src/markdown-open-requests.js";

describe("early Markdown open requests", () => {
	it("buffers cold opens, coalesces duplicate deliveries, and accepts a later warm open", async () => {
		const opens = new MarkdownOpenRequests();
		const delivered = vi.fn(async (_path: string) => undefined);
		const settled = vi.fn();
		opens.accept("/notes/first.md");
		opens.accept("/notes/first.md");
		opens.accept("/notes/second.md");
		expect(opens.hasPending()).toBe(true);
		expect(delivered).not.toHaveBeenCalled();
		opens.attach(delivered, settled);
		opens.accept("/notes/first.md");
		await vi.waitFor(() => expect(opens.hasPending()).toBe(false));
		expect(delivered.mock.calls).toEqual([["/notes/first.md"], ["/notes/second.md"]]);
		expect(settled).toHaveBeenCalledOnce();
		opens.accept("/notes/first.md");
		await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(3));
	});

	it("bounds the startup queue and lets failed deliveries finish", async () => {
		const opens = new MarkdownOpenRequests();
		for (let i = 0; i < 30; i++) opens.accept(`/notes/${i}.md`);
		const deliver = vi.fn(async (_path: string) => {
			throw new Error("File unavailable");
		});
		opens.attach(deliver);
		await vi.waitFor(() => expect(opens.hasPending()).toBe(false));
		expect(deliver).toHaveBeenCalledTimes(16);
	});
});
