import { type ChildProcess, execFile, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DesktopReadyMessage, desktopChildMessageSchema } from "../../src/core/api/desktop-runtime-protocol.js";
import { runtimeOwnershipClaimSchema } from "../../src/core/api/runtime-management.js";
import {
	acquireRuntimeOwnership,
	discoverRuntimeOwner,
	type RuntimeOwnershipLease,
} from "../../src/server/runtime-ownership.js";
import { createGitTestEnv, initGitRepository } from "../utilities/git-env.js";
import {
	getAvailablePort,
	prepareIntegrationRuntimeLaunch,
	resolveIntegrationEntrypoint,
	resolveIntegrationNodeArgs,
	startQuarterdeckServer,
	waitForExit,
} from "../utilities/integration-server.js";

const execute = promisify(execFile);

describe("internal runtime ownership and desktop relay attachment", () => {
	let directory: string;
	let stateHome: string;
	let projectPath: string;
	const children: ChildProcess[] = [];
	let server: Awaited<ReturnType<typeof startQuarterdeckServer>> | null;
	let lease: RuntimeOwnershipLease | null;
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "quarterdeck-coexistence-"));
		stateHome = join(directory, "state");
		projectPath = join(directory, "project");
		await mkdir(projectPath);
		initGitRepository(projectPath);
		server = null;
		lease = null;
	});
	afterEach(async () => {
		for (const child of children.splice(0)) {
			if (child.connected) child.disconnect();
			if (!(await waitForExit(child, 5_000))) {
				child.kill("SIGKILL");
				await waitForExit(child, 5_000);
			}
		}
		await server?.stop();
		await lease?.release();
		await rm(directory, { recursive: true, force: true });
	});

	async function invoke(...args: string[]) {
		const launch = prepareIntegrationRuntimeLaunch({
			args,
			env: { HOME: directory, USERPROFILE: directory, QUARTERDECK_STATE_HOME: stateHome },
		});
		return await execute(process.execPath, launch.args, {
			cwd: projectPath,
			env: launch.env,
			timeout: 20_000,
		});
	}

	async function launchDesktopRelay() {
		const startupId = randomUUID();
		const entrypoint = resolveIntegrationEntrypoint();
		const child = fork(entrypoint.path, ["--internal-runtime", "--port", "auto"], {
			execArgv: entrypoint.execArgv,
			cwd: projectPath,
			env: {
				...process.env,
				HOME: directory,
				USERPROFILE: directory,
				QUARTERDECK_STATE_HOME: stateHome,
				QUARTERDECK_DESKTOP_CHILD: "1",
				QUARTERDECK_AGENT_LAB: "1",
			},
			stdio: ["pipe", "pipe", "pipe", "ipc"],
		});
		children.push(child);
		child.stdout?.resume();
		child.stderr?.resume();
		const ready = new Promise<DesktopReadyMessage>((done, reject) => {
			child.once("error", reject);
			child.once("exit", (code) => reject(new Error(`Desktop relay exited before ready (${code}).`)));
			child.once("message", (value: unknown) => {
				const parsed = desktopChildMessageSchema.parse(value);
				if (parsed.type === "quarterdeck:desktop-ready") done(parsed);
				else reject(new Error("Desktop relay rejected startup."));
			});
		});
		child.send({
			type: "quarterdeck:desktop-startup",
			protocolVersion: 2,
			startupId,
			clientToken: "b".repeat(43),
			allowedOrigins: ["app://quarterdeck"],
		});
		return { child, startupId, ready: await ready };
	}

	it.runIf(process.platform === "win32")(
		"retries failed verification without reopening writes or releasing twice",
		async () => {
			await mkdir(stateHome);
			await writeFile(join(stateHome, "config.json"), "{}");
			const { stdout } = await execute(
				process.execPath,
				resolveIntegrationNodeArgs("test/utilities/runtime-shutdown-retry-child.ts"),
				{
					cwd: projectPath,
					env: createGitTestEnv({
						HOME: directory,
						USERPROFILE: directory,
						QUARTERDECK_STATE_HOME: stateHome,
						QUARTERDECK_RUNTIME_PORT: String(await getAvailablePort()),
					}),
					timeout: 65_000,
					killSignal: "SIGKILL",
				},
			);
			expect(stdout).toContain("Retried verification without reopening writes.");
		},
		75_000,
	);

	it("releases dirty Git custody after ready publication fails and admits a same-boot retry without acknowledgement", async () => {
		// An existing config skips first-run provider discovery. Git alone dirties custody.
		await mkdir(stateHome);
		await writeFile(join(stateHome, "config.json"), "{}");
		const port = await getAvailablePort();
		const rollback = execute(
			process.execPath,
			resolveIntegrationNodeArgs("test/utilities/runtime-startup-rollback-child.ts"),
			{
				cwd: projectPath,
				env: createGitTestEnv({
					HOME: directory,
					USERPROFILE: directory,
					QUARTERDECK_STATE_HOME: stateHome,
					QUARTERDECK_RUNTIME_PORT: String(port),
				}),
				timeout: 45_000,
				killSignal: "SIGKILL",
			},
		);
		expect((await rollback).stdout).toContain("Original ready publication error returned.");

		const ownership = join(stateHome, "runtime-ownership");
		const first = await readFile(join(ownership, "first-owner.json"), "utf8");
		const claim = runtimeOwnershipClaimSchema.parse(JSON.parse(first));
		expect(claim.process.pid).toBe(rollback.child.pid);
		expect(claim.bootIdentity).toMatch(/^(darwin|linux|windows):/u);
		for (const evidence of ["custody-dirty", "released"]) {
			expect(await readFile(join(ownership, evidence, `${claim.generation}.json`), "utf8")).toBe(first);
		}

		server = await startQuarterdeckServer({
			cwd: projectPath,
			homeDir: directory,
			port,
			extraEnv: { QUARTERDECK_STATE_HOME: stateHome },
		});
		const retry = await discoverRuntimeOwner(stateHome);
		expect(retry?.claim.previousGeneration).toBe(claim.generation);
		expect(retry?.claim.bootIdentity).toBe(claim.bootIdentity);
		expect(retry?.descriptor?.status).toBe("ready");
		await expect(readdir(join(ownership, "recovery-acknowledged"))).rejects.toMatchObject({ code: "ENOENT" });
	}, 90_000);

	// Three real CLI processes start and verify native process identity.
	// The complete scenario must outlive each subprocess's own startup budget.
	it("attaches a second internal launcher and desktop relay without starting another runtime", async () => {
		server = await startQuarterdeckServer({
			cwd: projectPath,
			homeDir: directory,
			port: await getAvailablePort(),
			extraEnv: { QUARTERDECK_STATE_HOME: stateHome },
		});
		const original = await discoverRuntimeOwner(stateHome);
		const beforeInstances = await readdir(join(stateHome, "diagnostics", "instances"));
		const other = await invoke("--port", String(await getAvailablePort()));
		expect(other.stdout.includes("Quarterdeck internal runtime already running.")).toBe(true);
		const relay = await launchDesktopRelay();
		expect(relay.ready.ownership).toBe("attached");
		expect(relay.ready.diagnosticInstanceId).toBeNull();
		expect(relay.ready.runtimeGeneration).toBe(original?.claim.generation);
		expect(relay.ready.runtimeOrigin).toBe(new URL(server.runtimeUrl).origin);
		const shutdown = new Promise<unknown>((done) => relay.child.once("message", done));
		relay.child.send({
			type: "quarterdeck:desktop-shutdown",
			protocolVersion: 2,
			startupId: relay.startupId,
			requestId: randomUUID(),
		});
		expect(await shutdown).toMatchObject({
			type: "quarterdeck:desktop-shutdown-result",
			outcome: { status: "clean" },
		});
		expect(await waitForExit(relay.child, 5_000)).toBe(true);
		expect(relay.child.exitCode).toBe(0);
		expect((await discoverRuntimeOwner(stateHome))?.claim.generation).toBe(original?.claim.generation);
		expect((await discoverRuntimeOwner(stateHome))?.processState).toBe("live");
		expect(await readdir(join(stateHome, "diagnostics", "instances"))).toEqual(beforeInstances);
		const response = await fetch(`${new URL(server.runtimeUrl).origin}/api/trpc/projects.list`, {
			headers: server.browserHeaders,
		});
		expect(response.status).toBe(200);
	}, 60_000);

	it("exits the attached relay when its owner exits first, without publishing a replacement claim", async () => {
		await mkdir(stateHome);
		await writeFile(join(stateHome, "config.json"), "{}");
		server = await startQuarterdeckServer({
			cwd: projectPath,
			homeDir: directory,
			port: await getAvailablePort(),
			extraEnv: { QUARTERDECK_STATE_HOME: stateHome },
		});
		const relay = await launchDesktopRelay();
		expect(relay.ready.ownership).toBe("attached");
		await server.stop();
		server = null;
		expect(await waitForExit(relay.child, 5_000)).toBe(true);
		expect(relay.child.exitCode).toBe(1);
		const owner = await discoverRuntimeOwner(stateHome);
		expect(owner?.claim.generation).toBe(relay.ready.runtimeGeneration);
		expect(owner?.released).toBe(true);
	}, 60_000);

	it("recognizes a live protocol-12 browser-capable descriptor and rejects it before startup cleanup", async () => {
		const admission = await acquireRuntimeOwnership({
			stateHome,
			quarterdeckVersion: "legacy-test",
			runtimeProtocolVersion: 12,
		});
		if (admission.kind !== "acquired") throw new Error("Expected isolated ownership.");
		lease = admission.lease;
		await lease.markReady({ host: "127.0.0.1", port: await getAvailablePort() });
		const descriptorPath = join(stateHome, "runtime-ownership", "descriptors", `${lease.generation}.json`);
		const descriptor = JSON.parse(await readFile(descriptorPath, "utf8")) as {
			capabilities: Record<string, unknown>;
		};
		await writeFile(
			descriptorPath,
			JSON.stringify({
				...descriptor,
				capabilities: { ...descriptor.capabilities, browserHttp: true, browserWebSocket: true },
			}),
		);
		const legacyOwner = await discoverRuntimeOwner(stateHome);
		expect(legacyOwner?.descriptor?.runtimeProtocolVersion).toBe(12);
		expect(legacyOwner?.descriptor?.capabilities).not.toHaveProperty("browserHttp");
		const marker = join(stateHome, "sentinel.lock");
		await writeFile(marker, "preserve");
		await expect(invoke()).rejects.toMatchObject({
			code: 1,
			stderr: expect.stringContaining("compatible Quarterdeck version"),
		});
		expect(await readFile(marker, "utf8")).toBe("preserve");
		await expect(readdir(join(stateHome, "diagnostics"))).rejects.toMatchObject({ code: "ENOENT" });
	}, 30_000);

	it("keeps the live owner's simulation ledger intact when an internal launcher attaches", async () => {
		const ledgerPath = join(directory, "host-events.json");
		const configPath = join(directory, "host-simulation.json");
		await writeFile(
			configPath,
			JSON.stringify({
				schemaVersion: 1,
				ledgerPath,
				pathScopes: [{ id: "primary_project", rootPath: projectPath }],
			}),
		);
		server = await startQuarterdeckServer({
			cwd: projectPath,
			homeDir: directory,
			port: await getAvailablePort(),
			extraArgs: ["--no-native-ui", "--simulate-host-integrations", configPath],
			extraEnv: { QUARTERDECK_STATE_HOME: stateHome },
		});
		const original = await discoverRuntimeOwner(stateHome);
		expect(original?.processState).toBe("live");
		const beforeInstances = await readdir(join(stateHome, "diagnostics", "instances"));
		const hostEventsUrl = `${new URL(server.runtimeUrl).origin}/api/agent-lab/host-events`;
		const seeded = await fetch(hostEventsUrl, {
			method: "POST",
			headers: { ...server.browserHeaders, "Content-Type": "application/json" },
			body: JSON.stringify({ kind: "clipboard_write", characterCount: 7 }),
			signal: AbortSignal.timeout(3_000),
		});
		expect(seeded.status).toBe(201);
		await seeded.arrayBuffer();
		const beforeLedger = await readFile(ledgerPath);
		const attached = await invoke("--no-native-ui", "--simulate-host-integrations", configPath);
		expect(attached.stdout.includes("Quarterdeck internal runtime already running.")).toBe(true);
		expect(attached.stdout.includes("Browser URL:")).toBe(false);
		expect((await readFile(ledgerPath)).equals(beforeLedger)).toBe(true);
		const after = await discoverRuntimeOwner(stateHome);
		expect(after?.claim).toEqual(original?.claim);
		expect(after?.processState).toBe("live");
		expect(await readdir(join(stateHome, "diagnostics", "instances"))).toEqual(beforeInstances);
		const liveLedger = await fetch(hostEventsUrl, {
			headers: server.browserHeaders,
			signal: AbortSignal.timeout(3_000),
		});
		expect(liveLedger.status).toBe(200);
		expect(await liveLedger.json()).toMatchObject({
			lastSequence: 1,
			events: [{ kind: "clipboard_write", sequence: 1, characterCount: 7 }],
		});
		expect((await readFile(ledgerPath)).equals(beforeLedger)).toBe(true);
	}, 45_000);

	it("refuses a live legacy descriptor before touching existing state", async () => {
		const instance = join(stateHome, "diagnostics", "instances", "legacy");
		await mkdir(instance, { recursive: true });
		await writeFile(join(instance, "runtime.json"), JSON.stringify({ pid: process.pid, status: "ready" }));
		const marker = join(stateHome, "sentinel.lock");
		await writeFile(marker, "preserve");
		await expect(invoke()).rejects.toMatchObject({
			code: 1,
			stderr: expect.stringContaining("without current ownership admission"),
		});
		expect(await readFile(marker, "utf8")).toBe("preserve");
		expect(await readdir(join(stateHome, "diagnostics", "instances"))).toEqual(["legacy"]);
	}, 30_000);
});
