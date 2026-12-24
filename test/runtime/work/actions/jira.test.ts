import { describe, expect, it } from "vitest";
import { jiraKey as key, ok, secret, setup } from "./fixtures.js";

const origin = "https://jira.example.com/context";
const cloudApi = `${origin}/rest/api/3`;
const serverApi = `${origin}/rest/api/2`;
const comment = { kind: "jira_comment", key, text: "First line.\n\n- Keep the literal punctuation." } as const;
const transition = { kind: "jira_transition", key, transitionId: "31", transitionName: "Start work" } as const;
const transitions = ok({ transitions: [{ id: "31", name: "Start work", to: { name: "In progress" } }] });
const cloudIdentity = ok({ accountId: "account-17", emailAddress: "alice@example.com" });
const serverIdentity = ok({ name: "alice" });
const serverProfile = { jiraAuth: "bearer", jiraUsername: "alice" } as const;
const assignSelf = { kind: "jira_assign_self", key } as const;

describe("Jira Work actions", () => {
	it("posts a Jira Cloud comment as Atlassian Document Format with Basic authentication", async () => {
		const fixture = setup(comment, [cloudIdentity, ok({ id: "101" })]);
		expect(fixture.action.preview).toBe(
			`Post a comment on ${origin} · ${key} as alice@example.com.\n\n${comment.text}`,
		);
		expect(await fixture.execute()).toMatchObject({
			status: "succeeded",
			resultUrl: `${origin}/browse/${key}?focusedCommentId=101#comment-101`,
		});
		const headers = expect.objectContaining({
			Authorization: `Basic ${Buffer.from(`alice@example.com:${secret}`).toString("base64")}`,
		});
		expect(fixture.request).toHaveBeenCalledTimes(2);
		expect(fixture.request).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ method: "GET", url: `${cloudApi}/myself`, headers }),
		);
		expect(fixture.request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				method: "POST",
				url: `${cloudApi}/issue/${key}/comment`,
				headers,
				body: {
					body: {
						type: "doc",
						version: 1,
						content: [
							{
								type: "paragraph",
								content: [
									{ type: "text", text: "First line." },
									{ type: "hardBreak" },
									{ type: "hardBreak" },
									{ type: "text", text: "- Keep the literal punctuation." },
								],
							},
						],
					},
				},
			}),
		);
	});

	it("posts Jira Server comments as plain text with a bearer token", async () => {
		const fixture = setup(comment, [serverIdentity, ok({ id: "101" })], serverProfile);
		expect(fixture.action.preview).toContain("as alice");
		expect(await fixture.execute()).toMatchObject({ status: "succeeded" });
		const headers = expect.objectContaining({ Authorization: `Bearer ${secret}` });
		expect(fixture.request).toHaveBeenCalledTimes(2);
		expect(fixture.request).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ method: "GET", url: `${serverApi}/myself`, headers }),
		);
		expect(fixture.request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				method: "POST",
				url: `${serverApi}/issue/${key}/comment`,
				headers,
				body: { body: comment.text },
			}),
		);
	});

	it("lists available transitions without changing the issue", async () => {
		const fixture = setup(transition, [transitions], { jiraAuth: "bearer" });
		expect(await fixture.executor.listJiraTransitions?.(key, fixture.context)).toEqual({
			ok: true,
			transitions: [{ id: "31", name: "Start work", toStatus: "In progress" }],
		});
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ method: "GET", url: `${serverApi}/issue/${key}/transitions` }),
		);
	});

	it("checks the approved transition name before sending the ID", async () => {
		const fixture = setup(transition, [cloudIdentity, transitions, ok(null, 204)]);
		expect(fixture.action.preview).toContain('"Start work" (ID 31)');
		expect(await fixture.execute()).toMatchObject({ status: "succeeded", resultUrl: `${origin}/browse/${key}` });
		expect(fixture.request).toHaveBeenCalledTimes(3);
		expect(fixture.request).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ method: "GET", url: `${cloudApi}/myself` }),
		);
		expect(fixture.request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ method: "GET", url: `${cloudApi}/issue/${key}/transitions` }),
		);
		expect(fixture.request).toHaveBeenNthCalledWith(
			3,
			expect.objectContaining({
				method: "POST",
				url: `${cloudApi}/issue/${key}/transitions`,
				body: { transition: { id: "31" } },
			}),
		);
	});

	it("blocks a renamed or unavailable transition", async () => {
		const fixture = setup({ ...transition, transitionName: "Complete work" }, [cloudIdentity, transitions]);
		expect(await fixture.execute()).toMatchObject({
			status: "blocked",
			message: expect.stringContaining("transition"),
		});
		expect(fixture.request).toHaveBeenCalledTimes(2);
	});

	it.each([
		["cloud_basic", cloudApi, cloudIdentity, "accountId", "account-17"],
		["bearer", serverApi, serverIdentity, "name", "alice"],
	] as const)(
		"assigns to the verified %s identity returned by /myself",
		async (jiraAuth, api, identity, field, value) => {
			const fixture = setup(assignSelf, [identity, ok(null, 204)], { jiraAuth, jiraUsername: "alice" });
			expect(await fixture.execute()).toMatchObject({ status: "succeeded" });
			expect(fixture.request).toHaveBeenCalledTimes(2);
			expect(fixture.request).toHaveBeenNthCalledWith(
				1,
				expect.objectContaining({ method: "GET", url: `${api}/myself` }),
			);
			expect(fixture.request).toHaveBeenNthCalledWith(
				2,
				expect.objectContaining({ method: "PUT", url: `${api}/issue/${key}/assignee`, body: { [field]: value } }),
			);
		},
	);

	it.each([comment, transition, assignSelf])("blocks $kind for a different Cloud token owner", async (payload) => {
		const fixture = setup(payload, [ok({ accountId: "account-29", emailAddress: "bob@example.com" })]);
		expect(await fixture.execute()).toMatchObject({
			status: "blocked",
			message: expect.stringContaining("Jira Cloud email"),
		});
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ method: "GET", url: `${cloudApi}/myself` }),
		);
	});

	it.each([comment, transition, assignSelf])("blocks $kind for a different Server token owner", async (payload) => {
		const fixture = setup(payload, [ok({ name: "bob", displayName: "alice" })], serverProfile);
		expect(await fixture.execute()).toMatchObject({
			status: "blocked",
			message: expect.stringContaining("Jira Server username"),
		});
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ method: "GET", url: `${serverApi}/myself` }),
		);
	});

	it("blocks a missing Server username without even reading the token", async () => {
		const fixture = setup(comment, [], { jiraAuth: "bearer" });
		expect(await fixture.execute()).toMatchObject({
			status: "blocked",
			message: expect.stringContaining("without a configured Jira Server username"),
		});
		expect(fixture.read).not.toHaveBeenCalled();
		expect(fixture.request).not.toHaveBeenCalled();
	});

	it("does not substitute an unconfigured account ID when Jira Cloud withholds the email", async () => {
		const fixture = setup(comment, [ok({ accountId: "account-17" })]);
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.request).toHaveBeenCalledTimes(1);
	});

	it("requires the verified user's account ID when assigning a Cloud issue", async () => {
		const fixture = setup(assignSelf, [ok({ emailAddress: "alice@example.com" })]);
		expect(await fixture.execute()).toMatchObject({
			status: "blocked",
			message: expect.stringContaining("account ID"),
		});
		expect(fixture.request).toHaveBeenCalledTimes(1);
	});

	it("treats a timeout reading the identity as a definite failure before sending", async () => {
		const fixture = setup(comment, [{ kind: "timeout" }]);
		expect(await fixture.execute()).toMatchObject({ status: "failed" });
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ method: "GET", url: `${cloudApi}/myself` }),
		);
	});

	it("does not write in practice mode", async () => {
		const fixture = setup(comment, [], { practice: true });
		expect(fixture.executor.practiceVariant(comment)).toBeNull();
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.request).not.toHaveBeenCalled();
	});
});
