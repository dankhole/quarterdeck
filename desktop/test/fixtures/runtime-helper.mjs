import { randomUUID } from "node:crypto";
import { fstatSync, statSync } from "node:fs";

function assertInstallationAdmission() {
	if (process.env.QUARTERDECK_INSTALLATION_LOCK_FD === undefined) return;
	const inherited = fstatSync(Number(process.env.QUARTERDECK_INSTALLATION_LOCK_FD));
	const expected = statSync(process.env.QUARTERDECK_INSTALLATION_LOCK_PATH);
	if (inherited.ino !== expected.ino || inherited.dev !== expected.dev) process.exit(7);
}

assertInstallationAdmission();
const mode = process.env.DESKTOP_FIXTURE_MODE;
const delayedReady = mode?.startsWith("late-ready");
const attached = mode === "attached-exit" || mode === "late-ready-attached";
let shutdownAttempts = 0;
let pendingStartup;
let pendingShutdown;

process.on("message", (message) => {
	if (message.type === "fixture:release-shutdown" && pendingShutdown) {
		process.send(pendingShutdown, () => process.exit(0));
		return;
	}
	if (message.type === "fixture:release-startup" && pendingStartup) {
		process.send(pendingStartup);
		return;
	}
	if (message.type === "quarterdeck:desktop-startup") {
		if (mode?.startsWith("refusal:")) {
			process.send({
				type: "quarterdeck:desktop-failed",
				protocolVersion: Number(process.env.DESKTOP_FIXTURE_RUNTIME_PROTOCOL),
				startupId: message.startupId,
				code: mode.slice("refusal:".length),
				message: "Synthetic private error text",
			});
			return;
		}
		const ready = {
			type: "quarterdeck:desktop-ready",
			protocolVersion: Number(process.env.DESKTOP_FIXTURE_RUNTIME_PROTOCOL),
			startupId: mode === "wrong-startup" || mode === "late-ready-mismatch" ? randomUUID() : message.startupId,
			runtimeOrigin: "http://127.0.0.1:12345",
			runtimeGeneration: randomUUID(),
			instanceId: "fixture",
			diagnosticInstanceId: attached ? null : randomUUID(),
			browserProtocolVersion: Number(process.env.DESKTOP_FIXTURE_BROWSER_PROTOCOL),
			packageVersion: "0.12.8",
			desktopBridgeVersion: 1,
			desktopTransportVersion: 1,
			ownership: attached ? "attached" : "owned",
		};
		if (delayedReady) pendingStartup = ready;
		else process.send(ready);
		if (["unexpected-exit", "attached-exit"].includes(process.env.DESKTOP_FIXTURE_MODE))
			setTimeout(() => process.exit(1), 20);
	}
	if (message.type === "quarterdeck:desktop-control") {
		if (process.env.DESKTOP_FIXTURE_MODE === "control-timeout") return;
		const response = {
			type: "quarterdeck:desktop-control-result",
			protocolVersion: Number(process.env.DESKTOP_FIXTURE_RUNTIME_PROTOCOL),
			startupId: message.startupId,
			requestId: message.requestId,
			result: { method: "get-quit-summary", owned: true, liveProcessCount: 2, pendingLaunches: false },
		};
		process.send({ ...response, requestId: randomUUID() });
		process.send(response);
	}
	if (message.type === "quarterdeck:desktop-shutdown") {
		assertInstallationAdmission();
		shutdownAttempts += 1;
		if (process.env.DESKTOP_FIXTURE_MODE === "shutdown-timeout") return;
		if (process.env.DESKTOP_FIXTURE_MODE === "no-ack") {
			process.exit(0);
			return;
		}
		const result = {
			type: "quarterdeck:desktop-shutdown-result",
			protocolVersion: Number(process.env.DESKTOP_FIXTURE_RUNTIME_PROTOCOL),
			startupId: message.startupId,
			requestId: message.requestId,
			outcome: { status: "clean", safeToExit: true, safeToReleaseOwnership: true },
		};
		if (process.env.DESKTOP_FIXTURE_MODE === "late-clean") {
			pendingShutdown = result;
			process.send({ type: "fixture:pending", shutdownAttempts });
			return;
		}
		if (process.env.DESKTOP_FIXTURE_MODE === "contradictory-clean") result.persistenceSettled = false;
		if (
			delayedReady ||
			["incomplete", "incomplete-settled", "incomplete-unsettled", "incomplete-wrong-identity"].includes(mode) ||
			(process.env.DESKTOP_FIXTURE_MODE === "retry-clean" && shutdownAttempts === 1)
		) {
			result.outcome = {
				status: "incomplete",
				safeToExit: false,
				safeToReleaseOwnership: false,
				reasons: ["persistence_failed"],
			};
			if (delayedReady) result.persistenceSettled = mode !== "late-ready-unsettled";
			else if (["incomplete-settled", "retry-clean"].includes(mode)) result.persistenceSettled = true;
			if (process.env.DESKTOP_FIXTURE_MODE === "incomplete-unsettled") result.persistenceSettled = false;
			if (process.env.DESKTOP_FIXTURE_MODE === "incomplete-wrong-identity") {
				process.send({ ...result, startupId: randomUUID(), persistenceSettled: true });
				process.send({ ...result, requestId: randomUUID(), persistenceSettled: true });
			}
			process.send(result);
			return;
		}
		process.send(result, () => process.exit(0));
	}
});
process.on("disconnect", () => process.exit(0));
