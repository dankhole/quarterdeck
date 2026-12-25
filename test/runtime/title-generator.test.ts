import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const codexMocks = vi.hoisted(() => ({
	callCodex: vi.fn(),
}));

const claudeMocks = vi.hoisted(() => ({
	callClaude: vi.fn(),
}));

vi.mock("../../src/title/codex-client", () => ({
	callCodex: codexMocks.callCodex,
}));

vi.mock("../../src/title/claude-client", () => ({
	callClaude: claudeMocks.callClaude,
}));

import {
	generateBranchName,
	generateTaskTitle,
	generateTaskTitleResult,
	_testing as llmTesting,
	resetGenerationHelperPolicyForTests,
	TITLE_GENERATION_UNAVAILABLE_MESSAGE,
} from "../../src/title";

beforeEach(() => {
	llmTesting.resetRateLimiter();
	resetGenerationHelperPolicyForTests();
	codexMocks.callCodex.mockReset().mockResolvedValue(null);
	claudeMocks.callClaude.mockReset().mockResolvedValue(null);
});

afterEach(() => {
	llmTesting.resetRateLimiter();
});

describe("generateTaskTitle", () => {
	const originalEnv = { ...process.env };

	beforeEach(() => {
		process.env.QUARTERDECK_TITLE_PROVIDER = "llm";
		process.env.QUARTERDECK_LLM_BASE_URL = "https://llm.example.com/v1";
		process.env.QUARTERDECK_LLM_API_KEY = "test-token";
		process.env.QUARTERDECK_LLM_MODEL = "test-model";
		codexMocks.callCodex.mockReset();
		codexMocks.callCodex.mockResolvedValue(null);
		claudeMocks.callClaude.mockReset();
		claudeMocks.callClaude.mockResolvedValue(null);
	});

	afterEach(() => {
		process.env = { ...originalEnv };
		vi.restoreAllMocks();
	});

	it("returns a title from a successful LLM response", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [{ message: { content: "Fix Auth Bug" } }],
				}),
				{ status: 200 },
			),
		);

		const title = await generateTaskTitle("fix the authentication bug in login.ts");
		expect(title).toBe("Fix Auth Bug");
	});

	it("uses saved Codex login by default", async () => {
		delete process.env.QUARTERDECK_TITLE_PROVIDER;
		delete process.env.QUARTERDECK_CODEX_TITLE_MODEL;
		codexMocks.callCodex.mockResolvedValue("Improve Title Reliability");
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		const title = await generateTaskTitle("make automatic title generation more reliable");

		expect(title).toBe("Improve Title Reliability");
		expect(codexMocks.callCodex).toHaveBeenCalledOnce();
		expect(claudeMocks.callClaude).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("falls back from Codex to a saved Claude login before the gateway", async () => {
		delete process.env.QUARTERDECK_TITLE_PROVIDER;
		codexMocks.callCodex.mockResolvedValue(null);
		claudeMocks.callClaude.mockResolvedValue("Improve Title Reliability");
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		const title = await generateTaskTitle("make automatic title generation more reliable");

		expect(title).toBe("Improve Title Reliability");
		expect(codexMocks.callCodex).toHaveBeenCalledOnce();
		expect(claudeMocks.callClaude).toHaveBeenCalledOnce();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("backs off Codex for later calls after one failure, to bound Codex -> Claude -> gateway latency", async () => {
		delete process.env.QUARTERDECK_TITLE_PROVIDER;
		codexMocks.callCodex.mockResolvedValue(null);
		claudeMocks.callClaude.mockResolvedValue("Improve Title Reliability");

		await generateTaskTitle("make automatic title generation more reliable");
		expect(codexMocks.callCodex).toHaveBeenCalledOnce();

		await generateTaskTitle("make automatic title generation more reliable again");
		expect(codexMocks.callCodex).toHaveBeenCalledOnce();
		expect(claudeMocks.callClaude).toHaveBeenCalledTimes(2);
	});

	it("skips Codex when the title provider is explicitly claude", async () => {
		process.env.QUARTERDECK_TITLE_PROVIDER = "claude";
		claudeMocks.callClaude.mockResolvedValue("Claude Title");
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		expect(await generateTaskTitle("make automatic title generation more reliable")).toBe("Claude Title");
		expect(codexMocks.callCodex).not.toHaveBeenCalled();
		expect(claudeMocks.callClaude).toHaveBeenCalledOnce();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("falls back from an explicit claude provider to the gateway", async () => {
		process.env.QUARTERDECK_TITLE_PROVIDER = "claude";
		claudeMocks.callClaude.mockResolvedValue(null);
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(JSON.stringify({ choices: [{ message: { content: "Gateway Title" } }] }), { status: 200 }),
			);

		expect(await generateTaskTitle("make titles reliable")).toBe("Gateway Title");
		expect(codexMocks.callCodex).not.toHaveBeenCalled();
		expect(claudeMocks.callClaude).toHaveBeenCalledOnce();
		expect(fetchSpy).toHaveBeenCalledOnce();
	});

	it("supports opt-in ephemeral Codex title generation", async () => {
		process.env.QUARTERDECK_TITLE_PROVIDER = "codex";
		delete process.env.QUARTERDECK_CODEX_TITLE_MODEL;
		codexMocks.callCodex.mockResolvedValue("Improve Title Reliability");
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		const title = await generateTaskTitle("make automatic title generation more reliable");

		expect(title).toBe("Improve Title Reliability");
		expect(codexMocks.callCodex).toHaveBeenCalledWith(
			expect.objectContaining({
				userPrompt: "make automatic title generation more reliable",
				// CLI startup and inference receive the helper's normal 20-second budget.
				timeoutMs: 20_000,
				model: "gpt-6-luna",
			}),
		);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("supports a Codex title model override", async () => {
		process.env.QUARTERDECK_TITLE_PROVIDER = "codex";
		process.env.QUARTERDECK_CODEX_TITLE_MODEL = "  custom-title-model  ";
		codexMocks.callCodex.mockResolvedValue("Custom Model Title");

		expect(await generateTaskTitle("use a custom model for task titles")).toBe("Custom Model Title");
		expect(codexMocks.callCodex).toHaveBeenCalledWith(expect.objectContaining({ model: "custom-title-model" }));
	});

	it("falls back from the default Codex provider to the gateway", async () => {
		delete process.env.QUARTERDECK_TITLE_PROVIDER;
		codexMocks.callCodex.mockResolvedValue(null);
		claudeMocks.callClaude.mockResolvedValue(null);
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(JSON.stringify({ choices: [{ message: { content: "Gateway Title" } }] }), { status: 200 }),
			);
		expect(await generateTaskTitle("make titles reliable")).toBe("Gateway Title");
		expect(codexMocks.callCodex).toHaveBeenCalledOnce();
		expect(claudeMocks.callClaude).toHaveBeenCalledOnce();
		expect(fetchSpy).toHaveBeenCalledOnce();
	});

	it("uses a deterministic title if all default providers fail", async () => {
		delete process.env.QUARTERDECK_TITLE_PROVIDER;
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
		expect(await generateTaskTitle("make automatic title generation more reliable")).toBe(
			"make automatic title generation more reliable",
		);
		expect(codexMocks.callCodex).toHaveBeenCalledOnce();
		expect(claudeMocks.callClaude).toHaveBeenCalledOnce();
	});

	it("reports model failure alongside a usable initial fallback", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("private network details"));
		await expect(generateTaskTitleResult("fix authentication bug")).resolves.toEqual({
			title: "fix authentication bug",
			error: TITLE_GENERATION_UNAVAILABLE_MESSAGE,
		});
	});

	it("reports model failure rather than calling an unchanged followup a success", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
		await expect(
			generateTaskTitleResult("fix authentication bug", { mode: "followup", currentTitle: "Existing Title" }),
		).resolves.toEqual({
			title: "Existing Title",
			error: TITLE_GENERATION_UNAVAILABLE_MESSAGE,
		});
	});

	it("does not report an error for intentionally local generation", async () => {
		process.env.QUARTERDECK_TITLE_PROVIDER = "local";
		await expect(generateTaskTitleResult("fix authentication bug")).resolves.toEqual({
			title: "fix authentication bug",
		});
		await expect(
			generateTaskTitleResult("fix authentication bug", { mode: "followup", currentTitle: "Existing Title" }),
		).resolves.toEqual({ title: "Existing Title" });
	});

	it("supports a local-only title provider", async () => {
		process.env.QUARTERDECK_TITLE_PROVIDER = "local";
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		expect(await generateTaskTitle("make automatic title generation more reliable")).toBe(
			"make automatic title generation more reliable",
		);
		expect(codexMocks.callCodex).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("uses the Codex default for an unsupported provider setting", async () => {
		process.env.QUARTERDECK_TITLE_PROVIDER = "unknown";
		codexMocks.callCodex.mockResolvedValue("Codex Title");
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		expect(await generateTaskTitle("make automatic title generation more reliable")).toBe("Codex Title");
		expect(codexMocks.callCodex).toHaveBeenCalledOnce();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("allows twenty seconds for task-title generation", async () => {
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ choices: [{ message: { content: "Fix Auth Bug" } }] }), { status: 200 }),
		);

		await generateTaskTitle("fix the authentication bug in login.ts");

		expect(timeoutSpy).toHaveBeenCalledWith(20_000);
	});

	it("builds the chat completions URL from a v1 base URL", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(JSON.stringify({ choices: [{ message: { content: "Title" } }] }), { status: 200 }),
			);

		await generateTaskTitle("some prompt");
		expect(fetchSpy).toHaveBeenCalledWith(
			"https://llm.example.com/v1/chat/completions",
			expect.objectContaining({ method: "POST" }),
		);
	});

	it("uses generic OpenAI-compatible LLM env vars when configured", async () => {
		process.env.QUARTERDECK_LLM_BASE_URL = "https://llm.example.com/v1";
		process.env.QUARTERDECK_LLM_API_KEY = "generic-token";
		process.env.QUARTERDECK_LLM_MODEL = "test-model";
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(JSON.stringify({ choices: [{ message: { content: "Generic Title" } }] }), { status: 200 }),
			);

		await generateTaskTitle("fix the authentication bug in login.ts");
		expect(fetchSpy).toHaveBeenCalledWith(
			"https://llm.example.com/v1/chat/completions",
			expect.objectContaining({
				headers: expect.objectContaining({ authorization: "Bearer generic-token" }),
				method: "POST",
			}),
		);
		const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
		expect(body.model).toBe("test-model");
	});

	it("falls back when env vars are missing", async () => {
		delete process.env.QUARTERDECK_LLM_BASE_URL;
		expect(await generateTaskTitle("fix the authentication bug in login.ts")).toBe(
			"fix the authentication bug in login.ts",
		);
	});

	it("falls back when API key is missing", async () => {
		delete process.env.QUARTERDECK_LLM_API_KEY;
		expect(await generateTaskTitle("fix the authentication bug in login.ts")).toBe(
			"fix the authentication bug in login.ts",
		);
	});

	it("falls back on non-ok response and discards the error body without reading it", async () => {
		const cancel = vi.fn();
		const response = new Response(new ReadableStream({ cancel }), { status: 500 });
		const text = vi.spyOn(response, "text");
		vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
		expect(await generateTaskTitle("fix the authentication bug in login.ts")).toBe(
			"fix the authentication bug in login.ts",
		);
		expect(cancel).toHaveBeenCalledOnce();
		expect(text).not.toHaveBeenCalled();
	});

	it("falls back on network error", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network failure"));
		expect(await generateTaskTitle("fix the authentication bug in login.ts")).toBe(
			"fix the authentication bug in login.ts",
		);
	});

	it("falls back on timeout", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(
			new DOMException("The operation was aborted due to timeout", "TimeoutError"),
		);
		expect(await generateTaskTitle("fix the authentication bug in login.ts")).toBe(
			"fix the authentication bug in login.ts",
		);
	});

	it("falls back when response has no choices", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
		expect(await generateTaskTitle("fix the authentication bug in login.ts")).toBe(
			"fix the authentication bug in login.ts",
		);
	});

	it("trims whitespace from the returned title", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ choices: [{ message: { content: "  Spaced Title  " } }] }), { status: 200 }),
		);
		expect(await generateTaskTitle("some prompt")).toBe("Spaced Title");
	});

	it("keeps the title and drops trailing transcript echoes", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								content: "Generate Title Failure\nHuman generated\nHuman: I see you generated a title.",
							},
						},
					],
				}),
				{ status: 200 },
			),
		);
		expect(await generateTaskTitle("investigate title generation failure")).toBe("Generate Title Failure");
	});

	it("keeps the title when a transcript echo is collapsed onto one line", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								content: "Generate Title Failure Human generated Human: I see you generated a title.",
							},
						},
					],
				}),
				{ status: 200 },
			),
		);
		expect(await generateTaskTitle("investigate title generation failure")).toBe("Generate Title Failure");
	});

	it("keeps legitimate human generated title text", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [{ message: { content: "Handle Human Generated Content" } }],
				}),
				{ status: 200 },
			),
		);
		expect(await generateTaskTitle("handle human generated content")).toBe("Handle Human Generated Content");
	});

	it("falls back when the returned title is only a transcript echo", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [{ message: { content: "Human generated\nHuman: I see you generated a title." } }],
				}),
				{ status: 200 },
			),
		);
		expect(await generateTaskTitle("fix the authentication bug in login.ts")).toBe(
			"fix the authentication bug in login.ts",
		);
	});

	it("falls back when the returned title is only a collapsed transcript echo", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [{ message: { content: "Human generated Human: I see you generated a title." } }],
				}),
				{ status: 200 },
			),
		);
		expect(await generateTaskTitle("fix the authentication bug in login.ts")).toBe(
			"fix the authentication bug in login.ts",
		);
	});

	it.each([
		"Title: Fix Login Timeout",
		"Título: Error de fechas en Excel",
		"タイトル：PDF 出力の文字化け",
		"Voici le titre : Erreur OAuth",
		"# Fix Login Timeout",
		"Check login at https://example.test/?token=private",
		"Sure, Fix Login Timeout",
		"Fix Login Timeout. Let me know if that works.",
		"- Fix Login Timeout",
		"Fix Login Timeout\nThis names the problem without claiming a cause.",
		"```\nFix Login Timeout\n```",
		'{"title": "Fix Login Timeout"}',
		"Could you share the logs?",
		"I’m sorry, but I can’t generate that title.",
		"Fix Login Timeout ".repeat(5).trim(),
	])("rejects malformed gateway output without repairing it: %j", async (content) => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }),
		);
		await expect(generateTaskTitleResult("investigate login timeout")).resolves.toEqual({
			title: "investigate login timeout",
			error: "The model did not return a usable title. Try again or enter a title manually.",
		});
	});

	it.each(["length", "content_filter"])("rejects an incomplete gateway title (%s)", async (finishReason) => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({ choices: [{ finish_reason: finishReason, message: { content: "Investigate Login" } }] }),
				{ status: 200 },
			),
		);
		await expect(generateTaskTitleResult("investigate timeout after signing in with OAuth")).resolves.toEqual({
			title: "investigate timeout after signing in with OAuth",
			error: TITLE_GENERATION_UNAVAILABLE_MESSAGE,
		});
	});

	it.each(["Surefire Plugin Skips Tests During Maven Builds", "What Changes After Search Reconnect", "a".repeat(80)])(
		"keeps a valid gateway title intact: %j",
		async (content) => {
			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }),
			);
			await expect(generateTaskTitleResult("review provider title validation")).resolves.toEqual({ title: content });
		},
	);

	it.each([
		['"Fix Login Timeout"', "Fix Login Timeout"],
		["“Fix Login Timeout”", "Fix Login Timeout"],
		["**Fix Login Timeout**", "Fix Login Timeout"],
		["#4521 Crash on Save", "#4521 Crash on Save"],
		["[Pi] Resume Shows Stale Output", "[Pi] Resume Shows Stale Output"],
		["`npm ci` Fails on Windows", "npm ci Fails on Windows"],
		["'Ghost' Tasks After Restart", "'Ghost' Tasks After Restart"],
		["This Title Bar Overflows on Resize", "This Title Bar Overflows on Resize"],
	])("keeps the useful title in %j", async (content, title) => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }),
		);
		await expect(generateTaskTitleResult("investigate a task")).resolves.toEqual({ title });
	});

	it("tries the next provider on invalid titles without backing off a transport that responded", async () => {
		delete process.env.QUARTERDECK_TITLE_PROVIDER;
		codexMocks.callCodex.mockResolvedValueOnce("x".repeat(81)).mockResolvedValueOnce("Avoid Redundant Login Calls");
		claudeMocks.callClaude.mockResolvedValueOnce("Title: Fix Login Timeout");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({ choices: [{ message: { content: "Investigate Timeout After OAuth Reconnect" } }] }),
				{
					status: 200,
				},
			),
		);

		await expect(generateTaskTitleResult("investigate the login timeout")).resolves.toEqual({
			title: "Investigate Timeout After OAuth Reconnect",
		});
		await expect(generateTaskTitleResult("avoid redundant login calls")).resolves.toEqual({
			title: "Avoid Redundant Login Calls",
		});
		expect(codexMocks.callCodex).toHaveBeenCalledTimes(2);
		expect(claudeMocks.callClaude).toHaveBeenCalledOnce();
		expect(fetchSpy).toHaveBeenCalledOnce();
	});

	it("bounds title prompts while retaining closing requests", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(JSON.stringify({ choices: [{ message: { content: "Title" } }] }), { status: 200 }),
			);

		const longPrompt = `Initial subject ${"x".repeat(8000)} Closing request`;
		await generateTaskTitle(longPrompt);

		const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
		expect(body.messages[1].content).toHaveLength(6000);
		expect(body.messages[1].content).toMatch(/^Initial subject/);
		expect(body.messages[1].content).toMatch(/Closing request$/);
	});

	it("uses separate initial and followup instructions with the current title", async () => {
		process.env.QUARTERDECK_TITLE_PROVIDER = "codex";
		codexMocks.callCodex.mockResolvedValue("Search and Recommendation Experience");
		await generateTaskTitle("Review sorting options");
		await generateTaskTitle("Recent conversation:\nImprove search and recommendations", {
			mode: "followup",
			currentTitle: "Review Sorting Options",
		});
		const initial = codexMocks.callCodex.mock.calls[0]?.[0];
		const followup = codexMocks.callCodex.mock.calls[1]?.[0];
		expect(initial.systemPrompt).toContain("Read the whole request, including its closing instructions");
		expect(initial.systemPrompt).toContain("distinguishing feature, symptom, or goal");
		expect(initial.systemPrompt).toContain("never present a suspected cause as fact");
		expect(initial.systemPrompt).toContain('"Restore Focus After Closing Search", not "Search UI Work"');
		expect(followup.systemPrompt).toContain("recent substantive user requests and corrections");
		expect(followup.systemPrompt).toContain('"yes, do that" adopts the proposal');
		expect(followup.systemPrompt).toContain("output exactly KEEP_TITLE and stop");
		expect(initial.systemPrompt).not.toContain("KEEP_TITLE");
		for (const packet of [initial, followup]) {
			expect(packet.systemPrompt).toContain("up to 10 words");
			expect(packet.systemPrompt).toContain("name that work and omit the ticket number");
			expect(packet.systemPrompt).toMatch(/(?:at most|never exceed) 80 characters/i);
		}
		expect(followup.systemPrompt).toContain("relies on a ticket number and generic workflow");
		expect(followup.systemPrompt).toContain("Shorten an unnecessarily wordy title even if the work hasn't changed");
		expect(followup.userPrompt).toContain("Current title:\nReview Sorting Options");
		expect(followup.userPrompt).toContain("Improve search and recommendations");
	});

	it("counts current-title framing against the context budget while retaining recent user direction", async () => {
		process.env.QUARTERDECK_TITLE_PROVIDER = "codex";
		codexMocks.callCodex.mockResolvedValue("Restore Search Scroll Position");
		const currentTitle =
			"Review the search sorting and filtering design before experimenting with alternative controls";
		await generateTaskTitle(`Recent conversation:\n${"x".repeat(8000)}\n\nUser:\nRestore scroll position instead`, {
			mode: "followup",
			currentTitle,
		});
		const userPrompt = codexMocks.callCodex.mock.calls[0]?.[0]?.userPrompt;
		expect(userPrompt).toHaveLength(6000);
		expect(userPrompt).toContain(`Current title:\n${currentTitle}\n\nRecent conversation:`);
		expect(userPrompt).toMatch(/User:\nRestore scroll position instead$/);
	});

	it("keeps a legacy title as stored when the model echoes its trimmed text", async () => {
		const title =
			"Title: Review the search sorting and filtering design before experimenting with alternative controls";
		const currentTitle = `  ${title}  `;
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ choices: [{ message: { content: title } }] }), { status: 200 }),
		);
		await expect(
			generateTaskTitleResult("User:\nCommit the changes", { mode: "followup", currentTitle }),
		).resolves.toEqual({
			title: currentTitle,
		});
	});

	it("uses the keep decision only when an existing title can be preserved", async () => {
		codexMocks.callCodex.mockResolvedValue("\nKEEP_TITLE\n");
		process.env.QUARTERDECK_TITLE_PROVIDER = "codex";
		const currentTitle = `  ${"Existing title ".repeat(12).trim()}  `;
		const prompt = "Clarify the tooltip for the new pause control";
		await expect(generateTaskTitleResult(prompt, { mode: "followup", currentTitle })).resolves.toEqual({
			title: currentTitle,
		});
		await expect(generateTaskTitleResult(prompt, { mode: "followup" })).resolves.toMatchObject({
			title: null,
			error: expect.stringContaining("did not return a usable title"),
		});
		await expect(generateTaskTitleResult(prompt)).resolves.toMatchObject({
			title: prompt,
			error: expect.stringContaining("did not return a usable title"),
		});
	});

	it.each(["KEEP_TITLE.", "KEEP_TITLE!", "KEEP_TITLE—", "keep_title", "Keep Title", '" KEEP_TITLE. "'])(
		"never publishes a malformed keep signal (%j)",
		async (content) => {
			vi.spyOn(globalThis, "fetch").mockImplementation(
				async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }),
			);
			const prompt = "Update the login timeout";
			const currentTitle = "Login Timing";
			const invalid = expect.stringContaining("did not return a usable title");
			await expect(generateTaskTitleResult(prompt, { mode: "followup", currentTitle })).resolves.toMatchObject({
				title: currentTitle,
				error: invalid,
			});
			await expect(generateTaskTitleResult(prompt)).resolves.toMatchObject({ title: prompt, error: invalid });
		},
	);

	it("retains the current title when a followup provider call fails or returns invalid output", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
		expect(
			await generateTaskTitle("User:\nRun tests and commit", {
				mode: "followup",
				currentTitle: "Search and Recommendation Experience",
			}),
		).toBe("Search and Recommendation Experience");
		fetchSpy.mockResolvedValue(
			new Response(JSON.stringify({ choices: [{ message: { content: "Human generated\nHuman: test echo" } }] }), {
				status: 200,
			}),
		);
		expect(await generateTaskTitle("Run tests", { mode: "followup", currentTitle: "Existing Title" })).toBe(
			"Existing Title",
		);
		expect(await generateTaskTitle(" ", { mode: "followup", currentTitle: "Existing Title" })).toBe("Existing Title");
		expect(await generateTaskTitle("Run tests", { mode: "followup" })).toBeNull();
	});

	it("does not overwrite a followup title with local transcript keyword extraction", async () => {
		process.env.QUARTERDECK_TITLE_PROVIDER = "local";
		expect(
			await generateTaskTitle("User:\nCommit the final changes", {
				mode: "followup",
				currentTitle: "Search Experience",
			}),
		).toBe("Search Experience");
		expect(codexMocks.callCodex).not.toHaveBeenCalled();
	});
});

describe("generateBranchName", () => {
	const originalEnv = { ...process.env };

	beforeEach(() => {
		process.env.QUARTERDECK_LLM_BASE_URL = "https://llm.example.com/v1";
		process.env.QUARTERDECK_LLM_API_KEY = "test-token";
		process.env.QUARTERDECK_LLM_MODEL = "test-model";
	});

	afterEach(() => {
		process.env = { ...originalEnv };
		vi.restoreAllMocks();
	});

	it("uses saved Codex login without requiring a gateway", async () => {
		delete process.env.QUARTERDECK_LLM_BASE_URL;
		codexMocks.callCodex.mockResolvedValue("fix-auth-bug");
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		expect(await generateBranchName("fix auth")).toBe("fix-auth-bug");
		expect(codexMocks.callCodex).toHaveBeenCalledOnce();
		expect(claudeMocks.callClaude).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("returns a branch name from a successful LLM response", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					choices: [{ message: { content: "fix-auth-bug" } }],
				}),
				{ status: 200 },
			),
		);

		const name = await generateBranchName("fix the authentication bug in login.ts");
		expect(name).toBe("fix-auth-bug");
	});

	it("uses the branch name system prompt, not the title prompt", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(JSON.stringify({ choices: [{ message: { content: "fix-bug" } }] }), { status: 200 }),
			);

		await generateBranchName("some prompt");
		const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
		const systemMessage = body.messages[0].content as string;
		expect(systemMessage).toContain("git branch name");
		expect(systemMessage).not.toContain("title");
	});

	it("returns null when env vars are missing", async () => {
		delete process.env.QUARTERDECK_LLM_BASE_URL;
		expect(await generateBranchName("some prompt")).toBeNull();
	});

	it("returns null on non-ok response", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("error", { status: 500 }));
		expect(await generateBranchName("some prompt")).toBeNull();
	});

	it("returns null on network error", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network failure"));
		expect(await generateBranchName("some prompt")).toBeNull();
	});

	it("truncates branch prompts longer than 1200 characters", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(JSON.stringify({ choices: [{ message: { content: "fix-bug" } }] }), { status: 200 }),
			);

		await generateBranchName("x".repeat(2000));

		const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
		expect(body.messages[1].content).toHaveLength(1200);
	});
});
