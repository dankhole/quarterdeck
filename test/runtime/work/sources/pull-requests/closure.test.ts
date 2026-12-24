import { expect, it } from "vitest";
import { ghPull, ghPullPath, httpError, iso, ok, scenario } from "./fixtures.js";

it("only closes previously open keys even if a new PR closes between listing and reading it", async () => {
	const { source, context } = scenario(
		"github",
		(url) => {
			if (url.pathname === ghPullPath) return ok([ghPull(7), ghPull(8)]);
			if (url.pathname === `${ghPullPath}/7`) return ok({ number: 7, state: "closed", merged_at: iso });
			if (url.pathname === `${ghPullPath}/8`)
				return ok({ number: 8, state: "closed", merged: false, merged_at: null });
			return httpError(404);
		},
		{ openSourceKeys: ["pr:host:ACME/widgets#8", "pr:other:ACME/widgets#7"] },
	);
	expect(await source.sync(context)).toMatchObject({
		ok: true,
		result: {
			complete: true,
			closedKeys: ["pr:host:ACME/widgets#8"],
			observations: [
				{
					sourceKey: "pr:host:ACME/widgets#8",
					title: "ACME-42 Add widgets",
					sourceClosed: true,
					changeNote: "Declined",
					facet: { state: "declined", queues: ["recently_closed"] },
				},
			],
		},
	});
});
