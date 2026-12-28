import { join } from "node:path";
import { readDesktopBundleIdentity } from "../../src/desktop-install/bundle-identity";
import { desktopFileSha256, readDesktopJson } from "../../src/desktop-install/files";
import { desktopResourcesPath } from "../../src/desktop-install/layout";
import { desktopBundleDistributionMode } from "../../src/desktop-install/metadata";
import { desktopArchitectureSchema } from "../../src/desktop-install/receipt";
import { ensurePrivateDiagnosticDirectories } from "../../src/diagnostics";
import { desktopBuildIdentitySchema } from "../../src/shared/desktop-installation-contract";
import { resolveDesktopAppExecutable } from "./desktop-fixture";
import { runDesktopSmoke } from "./desktop-smoke";
import { planStartupRuns, type StartupSample, summarizeStartupRuns } from "./desktop-startup-comparison";
import { createAgentLabRunId, getAgentLabArtifactRoot, resolveRunArtifactDir, writeJsonAtomic } from "./paths";

async function inspectBuild(path: string) {
	const { appPath } = await resolveDesktopAppExecutable(path);
	const resources = desktopResourcesPath(appPath, "win32");
	const identity = desktopBuildIdentitySchema.parse(
		await readDesktopJson(join(resources, "runtime/dist/build-manifest.json"), 4096),
	);
	const bundle = await readDesktopBundleIdentity(
		resources,
		identity.version,
		desktopArchitectureSchema.parse(process.arch),
		"win32",
	);
	if (desktopBundleDistributionMode(bundle) !== "local")
		throw new Error("Startup comparison requires local inspection-enabled packages.");
	const { electronVersion, nodeVersion, arch, runtimeLockSha256 } = bundle;
	const appAsarSha256 = await desktopFileSha256(join(resources, "app.asar"));
	return { appPath, build: { ...identity, electronVersion, nodeVersion, arch, runtimeLockSha256, appAsarSha256 } };
}

/** Each run owns a fresh installed app and profile. A failed run (including shutdown) aborts the comparison. */
export async function runDesktopStartupComparison(
	baselinePath: string,
	candidatePath: string,
	pairs: number,
	dirty = false,
) {
	if (process.platform !== "win32") throw new Error("Startup comparison requires Windows.");
	const plan = planStartupRuns(pairs);
	const fixture = dirty ? "dirty" : "clean";
	const baseline = await inspectBuild(baselinePath);
	const candidate = await inspectBuild(candidatePath);
	if (baseline.build.buildId === candidate.build.buildId) throw new Error("Choose two distinct packaged builds.");
	if (
		baseline.build.electronVersion !== candidate.build.electronVersion ||
		baseline.build.nodeVersion !== candidate.build.nodeVersion ||
		baseline.build.runtimeLockSha256 !== candidate.build.runtimeLockSha256
	) {
		throw new Error("Use matching Electron, bundled Node and runtime dependencies for startup comparison.");
	}
	const root = getAgentLabArtifactRoot();
	const artifactRoot = resolveRunArtifactDir(createAgentLabRunId("startup"), root);
	await ensurePrivateDiagnosticDirectories([root, artifactRoot]);
	const samples: StartupSample[] = [];
	const builds = { baseline: baseline.build, candidate: candidate.build };
	const reportPath = join(artifactRoot, "startup-comparison.json");
	for (const { first, variant } of plan) {
		const { appPath, build } = variant === "baseline" ? baseline : candidate;
		const result = await runDesktopSmoke({
			name: `${variant}-${first}`,
			appPath,
			artifactRoot,
			includeAgent: false,
			startup: { first, variant, build, dirty },
		});
		if (!result.startup) throw new Error(`Missing startup evidence: ${result.manifestPath}`);
		await writeJsonAtomic(join(result.artifactDir, "startup.json"), result.startup);
		samples.push(result.startup);
	}
	const summary = summarizeStartupRuns(samples);
	await writeJsonAtomic(reportPath, {
		schemaVersion: 1,
		platform: "win32",
		fixture,
		builds,
		samples,
		summary,
		limitations: [
			"Fresh process and synthetic profile; OS caches are not cleared. Hidden windows do not measure foreground paint.",
			"Launch to Board includes driver and process custody overhead, not fixture installation. Document timing excludes native startup.",
			"The second repository surface may reuse modules loaded by the first. These are observations, not timing thresholds.",
		],
	});
	return { reportPath, fixture, summary };
}
