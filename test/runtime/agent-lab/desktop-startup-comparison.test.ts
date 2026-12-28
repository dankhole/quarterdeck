import { describe, expect, it } from "vitest";
import {
	planStartupRuns,
	type StartupSample,
	summarizeStartupRuns,
} from "../../../scripts/agent-lab/desktop-startup-comparison";

function samples(pairs: number): StartupSample[] {
	return planStartupRuns(pairs).map(({ variant, first }, index) => ({
		variant,
		first,
		buildId: `build-${variant}`,
		runId: `run-${index}`,
		initialBoard: "activity",
		launchToBoardMs: 100,
		observationStartMs: 50,
		domContentLoadedMs: variant === "baseline" ? 25.06 : 25.14,
		gitMs: (first === "git" ? 80 : 30) + (variant === "candidate" ? index : 0),
		gitObservation: { visible: true, boardToGitMs: 1200, resourceStartFromGitMs: null, responseEndFromGitMs: null },
		filesMs: (first === "files" ? 60 : 20) - (variant === "candidate" ? index : 0),
		width: 1440,
		height: 900,
	}));
}

describe("planStartupRuns", () => {
	it("counterbalances launch order within each navigation order every four pairs", () => {
		const block = [
			{ variant: "baseline", first: "git" },
			{ variant: "candidate", first: "git" },
			{ variant: "candidate", first: "files" },
			{ variant: "baseline", first: "files" },
			{ variant: "candidate", first: "git" },
			{ variant: "baseline", first: "git" },
			{ variant: "baseline", first: "files" },
			{ variant: "candidate", first: "files" },
		];
		for (let pairs = 2; pairs <= 10; pairs++) {
			expect(planStartupRuns(pairs)).toEqual([...block, ...block, ...block].slice(0, pairs * 2));
		}
	});

	it.each([-1, 0, 1, 2.5, 11, NaN, Infinity])("rejects %s pairs", (pairs) => {
		expect(() => planStartupRuns(pairs)).toThrow(/2 to 10 pairs/);
	});
});

describe("summarizeStartupRuns", () => {
	it("reports the distribution of paired deltas, not a difference of medians or sorted samples", () => {
		const runs = samples(3);
		const timings = [100, 110, 100, 400, 300, 200];
		const result = summarizeStartupRuns(runs.map((run, index) => ({ ...run, launchToBoardMs: timings[index] })));
		expect(result.overall.pairs).toBe(3);
		expect(result.overall.launchToBoardMs).toEqual({
			baseline: { min: 100, median: 200, max: 400 },
			candidate: { min: 100, median: 110, max: 300 },
			pairedCandidateMinusBaseline: { min: -300, median: 10, max: 100 },
		});
		expect(result.overall.domContentLoadedMs.pairedCandidateMinusBaseline.median).toBe(0.1);
	});

	it("separates first and second navigations and counts each pair just once per group", () => {
		const { overall, gitFirst, filesFirst } = summarizeStartupRuns(samples(4));
		expect([overall.pairs, gitFirst.pairs, filesFirst.pairs]).toEqual([4, 2, 2]);
		expect(gitFirst.gitMs.candidate).toEqual({ min: 81, median: 82.5, max: 84 });
		expect(gitFirst.filesMs.pairedCandidateMinusBaseline).toEqual({ min: -4, median: -2.5, max: -1 });
		expect(filesFirst.filesMs.candidate).toEqual({ min: 53, median: 55.5, max: 58 });
		expect(filesFirst.gitMs.pairedCandidateMinusBaseline).toEqual({ min: 2, median: 4.5, max: 7 });
	});

	it("reports singleton subgroups at the minimum size and accepts zero durations", () => {
		const runs = samples(2);
		runs[2].gitMs = 0;
		const { gitFirst, filesFirst } = summarizeStartupRuns(runs);
		expect([gitFirst.pairs, filesFirst.pairs]).toEqual([1, 1]);
		expect(filesFirst.gitMs.candidate).toEqual({ min: 0, median: 0, max: 0 });
	});

	it("rejects incomplete, oversized, sparse or reordered plans", () => {
		const runs = samples(3);
		for (const invalid of [[], runs.slice(0, 2), runs.slice(0, 5), [...samples(10), ...runs]]) {
			expect(() => summarizeStartupRuns(invalid)).toThrow(/2 to 10 pairs/);
		}
		expect(() => summarizeStartupRuns(new Array<StartupSample>(4))).toThrow(/planned/);
		expect(() => summarizeStartupRuns([runs[1], runs[0], ...runs.slice(2)])).toThrow(/planned/);
		runs[3].first = "git";
		expect(() => summarizeStartupRuns(runs)).toThrow(/planned/);
	});

	it("requires stable distinct builds and unique, nonempty run IDs", () => {
		const sameBuild = samples(2).map((run) => ({ ...run, buildId: "same" }));
		expect(() => summarizeStartupRuns(sameBuild)).toThrow(/distinct/);
		for (const patch of [{ buildId: "other" }, { buildId: "" }, { runId: "run-0" }, { runId: " " }]) {
			const runs = samples(2);
			runs[3] = { ...runs[3], ...patch };
			expect(() => summarizeStartupRuns(runs)).toThrow(/ID/);
		}
	});

	it("requires the same recognized initial board throughout the comparison", () => {
		const runs = samples(2);
		runs[2].initialBoard = "project";
		expect(() => summarizeStartupRuns(runs)).toThrow(/initial board/);
		const unexpected = runs.map((run) => ({ ...run, initialBoard: "unknown" }));
		// @ts-expect-error A malformed artifact can name an unsupported board in every run.
		expect(() => summarizeStartupRuns(unexpected)).toThrow(/initial board/);
	});

	it("reports driver observation delay separately and rejects observations starting after board detection", () => {
		const runs = samples(2).map((run) => ({ ...run, initialBoard: "project" as const }));
		runs[1].observationStartMs = runs[1].launchToBoardMs;
		runs[2].observationStartMs = 0;
		const { overall, gitFirst, filesFirst } = summarizeStartupRuns(runs);
		expect(overall.observationStartMs.candidate).toEqual({ min: 0, median: 50, max: 100 });
		expect(gitFirst.observationStartMs.pairedCandidateMinusBaseline.median).toBe(50);
		expect(filesFirst.observationStartMs.pairedCandidateMinusBaseline.median).toBe(-50);
		expect(overall.launchToBoardMs.candidate.median).toBe(100);
		runs[1].observationStartMs += 0.01;
		expect(() => summarizeStartupRuns(runs)).toThrow(/observationStartMs exceeds launchToBoardMs/);
	});

	it("requires one valid measured viewport", () => {
		for (const patch of [{ width: 1441 }, { height: 899 }]) {
			const runs = samples(2);
			runs[2] = { ...runs[2], ...patch };
			expect(() => summarizeStartupRuns(runs)).toThrow(/viewport/);
		}
		for (const width of [0, -1, 42.5, Infinity]) {
			expect(() => summarizeStartupRuns(samples(2).map((run) => ({ ...run, width })))).toThrow(/viewport/);
		}
	});

	it.each(["launchToBoardMs", "observationStartMs", "domContentLoadedMs", "gitMs", "filesMs"] as const)(
		"rejects invalid %s rather than dropping a run",
		(metric) => {
			for (const value of [NaN, Infinity, -0.1]) {
				const runs = samples(2);
				runs[1][metric] = value;
				expect(() => summarizeStartupRuns(runs)).toThrow(metric);
			}
		},
	);
});
