import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownPreview } from "./markdown-preview";

function preview(content: string, scope: "project" | "standalone"): DocumentFragment {
	const template = document.createElement("template");
	template.innerHTML = renderToStaticMarkup(<MarkdownPreview content={content} scope={scope} />);
	return template.content;
}

const commonMarkdown = [
	"# A heading",
	"",
	"- [x] done",
	"",
	"[relative note](./neighbor.md) [web link](https://example.invalid/) <https://example.invalid/autolink>",
	"",
	"![local image](./neighbor.png) ![remote image](https://example.invalid/image.png)",
	"",
	"```js",
	"const hello = '<img src=mock onerror=notCode>';",
	"```",
].join("\n");

function expectSharedMarkdown(content: DocumentFragment): void {
	expect(content.querySelector("h1")?.textContent).toBe("A heading");
	expect(content.querySelector('input[type="checkbox"][checked][disabled]')).not.toBeNull();
	expect(content.querySelector("pre code.kb-syntax .token.keyword")?.textContent).toBe("const");
	expect(content.querySelector("pre code")?.textContent).toContain("<img src=mock onerror=notCode>");
	expect(content.querySelector("pre img")).toBeNull();
}

describe("Markdown preview scopes", () => {
	it("renders useful Markdown without raw HTML, navigation, or resource loads in standalone documents", () => {
		const content = preview(
			`${commonMarkdown}\n\n[fragment](#heading) [scheme](javascript:alert%281%29) ![data image](data:image/svg+xml,test)\n\n` +
				'<img src="./raw-html.png"><iframe src="https://example.invalid"></iframe>\n\n```constructor\nunknown grammar\n```',
			"standalone",
		);
		expectSharedMarkdown(content);
		expect(content.querySelector("[href], [src], [srcset], a, img, iframe, link, script")).toBeNull();
		expect(content.textContent).toContain("relative note web link https://example.invalid/autolink");
		expect(content.textContent).toContain("[Image: local image] [Image: remote image]");
		expect(content.textContent).toContain("[Image: data image]");
		expect(content.textContent).toContain("unknown grammar");
		expect(content.textContent).not.toContain("raw-html.png");
	});

	it("keeps project preview links, images, GFM, and code highlighting", () => {
		const content = preview(commonMarkdown, "project");
		expectSharedMarkdown(content);
		expect(content.querySelector('a[href="./neighbor.md"]')?.textContent).toBe("relative note");
		expect(content.querySelector('a[href="https://example.invalid/"]')?.textContent).toBe("web link");
		expect(content.querySelector('img[src="./neighbor.png"]')?.getAttribute("alt")).toBe("local image");
		expect(content.querySelector('img[src="https://example.invalid/image.png"]')).not.toBeNull();
	});
});
