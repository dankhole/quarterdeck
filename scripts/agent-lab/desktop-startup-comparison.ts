export type StartupSample = {
	variant: "baseline" | "candidate";
	first: "git" | "files";
	buildId: string;
	runId: string;
	initialBoard: "activity" | "project";
	launchToBoardMs: number;
	/** Time from launch until the driver could begin observing the initial UI, not a readiness signal. */
	observationStartMs: number;
	domContentLoadedMs: number;
	gitMs: number;
	filesMs: number;
	gitObservation: {
		visible: boolean;
		boardToGitMs: number;
		/** Resource Timing, not evaluation. Negative offsets mean the fetch preceded activation. */
		resourceStartFromGitMs: number | null;
		responseEndFromGitMs: number | null;
	};
	width: number;
	height: number;
};

type PlannedRun = Pick<StartupSample, "variant" | "first">;
const metrics = ["launchToBoardMs", "observationStartMs", "domContentLoadedMs", "gitMs", "filesMs"] as const;

export function planStartupRuns(pairs: number): PlannedRun[] {
	if (!Number.isInteger(pairs) || pairs < 2 || pairs > 10)
		throw new Error("Startup comparison requires an integer from 2 to 10 pairs.");

	const runs: PlannedRun[] = [];
	for (let pair = 0; pair < pairs; pair++) {
		const first = pair % 2 === 0 ? "git" : "files";
		// AB, BA, BA, AB: reverse each navigation order's launch order on its next appearance.
		const baselineFirst = pair % 4 === 0 || pair % 4 === 3;
		runs.push(
			{ variant: baselineFirst ? "baseline" : "candidate", first },
			{ variant: baselineFirst ? "candidate" : "baseline", first },
		);
	}
	return runs;
}

function validateSamples(samples: StartupSample[]) {
	if (!Array.isArray(samples)) throw new Error("Expected startup samples in planned order.");
	const plan = planStartupRuns(samples.length / 2);
	const runIds = new Set<string>();
	const builds: Partial<Record<StartupSample["variant"], string>> = {};
	for (const [index, { variant, first }] of plan.entries()) {
		const sample = samples[index];
		if (!sample || sample.variant !== variant || sample.first !== first)
			throw new Error(`Startup run ${index + 1} does not match the planned variant and navigation order.`);
		const { runId, buildId, initialBoard, width, height } = sample;
		if ((initialBoard !== "activity" && initialBoard !== "project") || initialBoard !== samples[0].initialBoard)
			throw new Error(`Invalid or mismatched initial board at startup run ${index + 1}.`);
		if (typeof runId !== "string" || !runId || runId.trim() !== runId || runIds.has(runId))
			throw new Error(`Invalid or duplicate startup run ID at run ${index + 1}.`);
		runIds.add(runId);
		if (typeof buildId !== "string" || !buildId || buildId.trim() !== buildId)
			throw new Error(`Invalid startup build ID at run ${index + 1}.`);
		builds[variant] ??= buildId;
		if (builds[variant] !== buildId || builds.baseline === builds.candidate)
			throw new Error("Startup comparison requires distinct, stable baseline and candidate build IDs.");
		if (
			!Number.isSafeInteger(width) ||
			!Number.isSafeInteger(height) ||
			width < 1 ||
			height < 1 ||
			width !== samples[0].width ||
			height !== samples[0].height
		)
			throw new Error(`Invalid or mismatched startup viewport at run ${index + 1}.`);
		for (const metric of metrics) {
			if (!Number.isFinite(sample[metric]) || sample[metric] < 0)
				throw new Error(`Invalid ${metric} at startup run ${index + 1}.`);
		}
		if (sample.observationStartMs > sample.launchToBoardMs)
			throw new Error(`observationStartMs exceeds launchToBoardMs at startup run ${index + 1}.`);
	}
}

function describeMs(values: number[]) {
	values.sort((a, b) => a - b);
	const middle = Math.floor(values.length / 2);
	const median = values.length % 2 ? values[middle] : values[middle - 1] / 2 + values[middle] / 2;
	// Round only the reported statistics, not the observations or the paired differences.
	const round = (ms: number) => Number(ms.toFixed(1));
	return { min: round(values[0]), median: round(median), max: round(values[values.length - 1]) };
}

function summarizeGroup(samples: StartupSample[]) {
	// The validated plan leaves one run of each variant per pair, in the same pair order.
	const baseline = samples.filter((sample) => sample.variant === "baseline");
	const candidate = samples.filter((sample) => sample.variant === "candidate");
	function compare(metric: (typeof metrics)[number]) {
		return {
			baseline: describeMs(baseline.map((sample) => sample[metric])),
			candidate: describeMs(candidate.map((sample) => sample[metric])),
			pairedCandidateMinusBaseline: describeMs(
				candidate.map((sample, index) => sample[metric] - baseline[index][metric]),
			),
		};
	}
	return {
		pairs: baseline.length,
		launchToBoardMs: compare("launchToBoardMs"),
		observationStartMs: compare("observationStartMs"),
		domContentLoadedMs: compare("domContentLoadedMs"),
		gitMs: compare("gitMs"),
		filesMs: compare("filesMs"),
	};
}

export function summarizeStartupRuns(samples: StartupSample[]) {
	validateSamples(samples);
	return {
		overall: summarizeGroup(samples),
		gitFirst: summarizeGroup(samples.filter((sample) => sample.first === "git")),
		filesFirst: summarizeGroup(samples.filter((sample) => sample.first === "files")),
	};
}
