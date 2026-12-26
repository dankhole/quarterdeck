import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
	buildMobileMessageRendererJs,
	mobileMessageRendererCss,
} from "../../../src/companion/mobile-message-renderer.js";

class DomNode {
	textContent = "";
	className = "";
	tagName: string;
	children: DomNode[] = [];
	attributes = new Map<string, string>();
	dataset: Record<string, string> = {};
	disabled = false;
	type = "";
	href = "";
	target = "";
	rel = "";
	referrerPolicy = "";
	start = 1;
	onclick: (() => unknown) | null = null;

	constructor(tagName: string) {
		this.tagName = tagName;
	}

	append(...nodes: DomNode[]) {
		this.children.push(...nodes.flatMap((node) => (node.tagName === "#fragment" ? node.children : [node])));
	}

	replaceChildren(...nodes: DomNode[]) {
		this.children = [];
		this.append(...nodes);
	}

	setAttribute(name: string, value: string) {
		this.attributes.set(name, value);
	}
}

function descendants(node: DomNode): DomNode[] {
	return [node, ...node.children.flatMap(descendants)];
}

function renderedMessage() {
	const body = new DomNode("body");
	const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
	const window = {} as { renderMobileMessage?: (container: DomNode, entry: unknown) => void };
	runInNewContext(buildMobileMessageRendererJs(), {
		document: {
			body,
			createElement: (tag: string) => new DomNode(tag),
			createTextNode: (value: string) => Object.assign(new DomNode("#text"), { textContent: value }),
			createDocumentFragment: () => new DomNode("#fragment"),
		},
		window,
		navigator: { clipboard },
		URL,
		setTimeout: vi.fn(),
	});
	if (!window.renderMobileMessage) throw new Error("Renderer was not installed.");
	return { container: new DomNode("div"), clipboard, render: window.renderMobileMessage };
}

function allText(node: DomNode): string {
	return node.textContent + node.children.map(allText).join("");
}

describe("mobile message renderer", () => {
	it("renders plain user and boundary text without adding author chrome", () => {
		const page = renderedMessage();
		page.render(page.container, { id: "user-1", role: "user", text: "Look at C:\\repo\\README.md\n<not html>" });

		expect(page.container.children).toHaveLength(1);
		expect(page.container.children[0]).toMatchObject({
			className: "mobile-message-plain",
			textContent: "Look at C:\\repo\\README.md\n<not html>",
		});
		expect(descendants(page.container).map((node) => node.tagName)).not.toContain("a");

		page.render(page.container, { id: "boundary-1", role: "boundary", text: "Conversation restarted" });
		expect(page.container.children[0]).toMatchObject({
			className: "mobile-message-boundary",
			textContent: "Conversation restarted",
		});
	});

	it("renders the supported assistant Markdown through DOM nodes only", async () => {
		const page = renderedMessage();
		page.render(page.container, {
			id: "assistant-1",
			role: "assistant",
			text: [
				"A **bold** and _calm_ [safe link](https://example.test/docs?q=1).",
				"",
				"- first item",
				"- second with `inline code`",
				"",
				"3. third",
				"4. fourth",
				"",
				"```ts",
				"const greeting = 'hello';",
				"```",
			].join("\n"),
		});

		const nodes = descendants(page.container);
		const strong = nodes.find((node) => node.tagName === "strong");
		const emphasis = nodes.find((node) => node.tagName === "em");
		expect(strong && allText(strong)).toBe("bold");
		expect(emphasis && allText(emphasis)).toBe("calm");
		expect(nodes.find((node) => node.tagName === "ol")?.start).toBe(3);
		expect(nodes.find((node) => node.tagName === "a")).toMatchObject({
			href: "https://example.test/docs?q=1",
			target: "_blank",
			rel: "noopener noreferrer",
			referrerPolicy: "no-referrer",
		});
		const copy = nodes.find((node) => node.className === "mobile-message-copy");
		expect(copy?.textContent).toBe("Copy");
		await copy?.onclick?.();
		expect(page.clipboard.writeText).toHaveBeenCalledWith("const greeting = 'hello';");
		expect(copy?.textContent).toBe("Copied");
	});

	it("separates response headings from authored emphasis and labels only tagged fences", async () => {
		const page = renderedMessage();
		page.render(page.container, {
			role: "assistant",
			text: "Intro\n## Verification\n**Passed**\n```\n  raw <text>\n```\n```c++\n42\n```",
		});
		const nodes = descendants(page.container);
		expect(nodes.filter((node) => node.tagName === "h2").map(allText)).toEqual(["Verification"]);
		expect(nodes.filter((node) => node.tagName === "strong").map(allText)).toEqual(["Passed"]);
		expect(nodes.filter((node) => node.className === "mobile-message-code-language").map(allText)).toEqual(["c++"]);
		const copies = nodes.filter((node) => node.className === "mobile-message-copy");
		expect(copies).toHaveLength(2);
		await copies[0]?.onclick?.();
		expect(page.clipboard.writeText).toHaveBeenCalledWith("  raw <text>");
	});

	it("keeps hostile markup, images, non-web destinations, and filesystem paths inert", () => {
		const page = renderedMessage();
		const hostile = [
			"<img src=x onerror=alert(1)> <script>alert(1)</script>",
			"![remote image](https://tracker.example/pixel.png)",
			"[bad](javascript:alert(1)) [file](file:///C:/secrets.txt) [good](http://example.test)",
			"C:\\Users\\name\\secret.txt and /home/name/secret.txt",
		].join("\n\n");
		page.render(page.container, { id: "assistant-2", role: "assistant", text: hostile });

		const nodes = descendants(page.container);
		const links = nodes.filter((node) => node.tagName === "a");
		expect(links).toHaveLength(1);
		expect(links[0].href).toBe("http://example.test/");
		expect(nodes.map((node) => node.tagName)).not.toContain("img");
		expect(nodes.map((node) => node.tagName)).not.toContain("script");
		expect(allText(page.container)).toContain("<img src=x onerror=alert(1)>");
		expect(allText(page.container)).toContain("![remote image](https://tracker.example/pixel.png)");
		expect(allText(page.container)).toContain("C:\\Users\\name\\secret.txt");
	});

	it("falls back to inert text for unsupported fence-like lines without stalling", () => {
		const page = renderedMessage();
		const malformedFences = [
			"````",
			"```ts extra-token",
			"```typescript with a prose suffix",
			"  ````md",
			"The renderer remains responsive after malformed fences.",
		].join("\n");
		page.render(page.container, { id: "assistant-fence", role: "assistant", text: malformedFences });

		const nodes = descendants(page.container);
		expect(nodes.filter((node) => node.className === "mobile-message-code-block")).toHaveLength(0);
		expect(allText(page.container)).toBe(malformedFences);
	});

	it("preserves Unicode and safely handles very large or malformed Markdown-like input", () => {
		const page = renderedMessage();
		const unicode = "👩🏽‍💻 café — 日本語\n\n";
		const large = "word ".repeat(80_000);
		const malformed = `${"[".repeat(20_000)}](javascript:alert(1))`;
		page.render(page.container, { id: "assistant-3", role: "assistant", text: `${unicode}${large}${malformed}` });

		expect(allText(page.container)).toContain("👩🏽‍💻 café — 日本語");
		expect(allText(page.container)).toContain("word word word");
		expect(descendants(page.container).filter((node) => node.tagName === "a")).toHaveLength(0);
	});

	it("ships local body styles and no dynamic-code or HTML injection path", () => {
		const script = buildMobileMessageRendererJs();
		expect(mobileMessageRendererCss).toContain(".mobile-message-code-block");
		expect(mobileMessageRendererCss).toContain("overflow: auto");
		expect(script).toContain("window.renderMobileMessage = renderMobileMessage");
		expect(script).not.toMatch(/\b(?:eval|Function|innerHTML|insertAdjacentHTML)\b/);
	});
});
