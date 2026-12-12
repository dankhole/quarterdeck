// @vitest-environment node
import type { WorkTaskLinksResponse } from "@runtime-contract";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { WorkTaskLinksContext, WorkTaskMetadata } from "./work-task-indicator";

const link: WorkTaskLinksResponse["links"][number] = {
	taskId: "acme-task",
	taskCreatedAt: 12,
	itemId: "acme-12",
	profileId: "example",
	title: "Check the example build",
	url: "https://example.com/build/12",
	sourceClosed: true,
	source: "jenkins",
};

function render(links: WorkTaskLinksResponse["links"]) {
	return renderToStaticMarkup(
		<WorkTaskLinksContext.Provider value={links}>
			<WorkTaskMetadata taskId="acme-task" taskCreatedAt={12}>
				<span>Existing metadata</span>
			</WorkTaskMetadata>
		</WorkTaskLinksContext.Provider>,
	);
}

it("includes closed-at-source status in the name of the work item link", () => {
	const markup = render([link]);
	expect(markup).toContain(`href="${link.url}"`);
	expect(markup).toContain(`aria-label="From work item · Closed at source: ${link.title}"`);
});

it.each(["jenkins", "pagerduty", "datadog", "outlook"] as const)("does not link an HTTP %s item", (source) => {
	const markup = render([{ ...link, source, url: "http://example.com" }]);
	expect(markup).toContain("From work item · Closed at source");
	expect(markup).not.toContain("href=");
});

it("summarizes multiple sources without linking to an arbitrary one", () => {
	const markup = render([link, { ...link, itemId: "acme-14", sourceClosed: false }]);
	expect(markup).toContain("From 2 work items · 1 closed at source");
	expect(markup).not.toContain("href=");
	expect(render([{ ...link, taskCreatedAt: 11 }])).toBe("<span>Existing metadata</span>");
});
