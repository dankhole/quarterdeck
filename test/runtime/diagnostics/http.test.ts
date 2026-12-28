import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	collectDiagnosticCapture,
	createRuntimeDiagnostics,
	handleDiagnosticsHttpRequest,
	probeRuntimeDiagnosticInstance,
	type RuntimeDiagnostics,
} from "../../../src/diagnostics";

describe("diagnostics HTTP authentication", () => {
	let directory: string;
	let diagnostics: RuntimeDiagnostics;
	let server: Server;
	let origin: string;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "quarterdeck-diagnostics-http-"));
		diagnostics = await createRuntimeDiagnostics({
			stateHome: directory,
			host: "127.0.0.1",
			port: 42_424,
			quarterdeckVersion: "test",
		});
		server = createServer((request, response) => {
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			void handleDiagnosticsHttpRequest(request, response, url, diagnostics).then((handled) => {
				if (!handled) {
					response.writeHead(404);
					response.end();
				}
			});
		});
		await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
		origin = `http://127.0.0.1:${address.port}`;
	});

	afterEach(async () => {
		await new Promise<void>((resolveClose, rejectClose) => {
			server.close((error) => (error ? rejectClose(error) : resolveClose()));
		});
		await diagnostics.close();
		await rm(directory, { recursive: true, force: true });
	});

	it("rejects unauthenticated requests and never returns the private token", async () => {
		const rejected = await fetch(`${origin}/api/diagnostics/status`);
		expect(rejected.status).toBe(403);

		const token = diagnostics.instance.getDescriptor().diagnosticToken;
		const accepted = await fetch(`${origin}/api/diagnostics/status`, {
			headers: { "x-quarterdeck-diagnostic-token": token },
		});
		expect(accepted.status).toBe(200);
		const body = await accepted.text();
		expect(body).not.toContain(token);
		expect(JSON.parse(body)).toMatchObject({
			descriptor: { runtimeInstanceId: diagnostics.runtimeInstanceId },
			health: { runtimeInstanceId: diagnostics.runtimeInstanceId },
		});
	});

	it("authenticates the runtime instance identity instead of trusting PID liveness", async () => {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Test server did not bind a TCP port.");
		const descriptor = { ...diagnostics.instance.getDescriptor(), port: address.port };
		const matching = await probeRuntimeDiagnosticInstance({
			descriptor,
			descriptorPath: diagnostics.instance.descriptorPath,
			pidAlive: true,
		});
		const mismatched = await probeRuntimeDiagnosticInstance({
			descriptor: { ...descriptor, runtimeInstanceId: "different-runtime" },
			descriptorPath: diagnostics.instance.descriptorPath,
			pidAlive: true,
		});

		expect(matching).toEqual({ reachable: true, instanceMatches: true });
		expect(mismatched).toEqual({ reachable: true, instanceMatches: false });
	});

	it("requires the browser capability and explicit opt-in for live diagnostics", async () => {
		const clientId = "browser-client";
		const capability = diagnostics.issueBrowserCapability(clientId);
		const headers = {
			"content-type": "application/json",
			"x-quarterdeck-client-id": clientId,
			"x-quarterdeck-diagnostic-capability": capability,
		};

		const rejected = await fetch(`${origin}/api/diagnostics/browser-subscription`, {
			method: "POST",
			body: JSON.stringify({ subscribed: true, revision: 1 }),
		});
		expect(rejected.status).toBe(403);

		const subscribed = await fetch(`${origin}/api/diagnostics/browser-subscription`, {
			method: "POST",
			headers,
			body: JSON.stringify({ subscribed: true, revision: 1 }),
		});
		expect(subscribed.status).toBe(200);
		expect(await subscribed.json()).toMatchObject({ subscribed: true, revision: 1, records: expect.any(Array) });
		expect(diagnostics.hasBrowserLiveSubscribers()).toBe(true);

		await fetch(`${origin}/api/diagnostics/browser-subscription`, {
			method: "POST",
			headers,
			body: JSON.stringify({ subscribed: false, revision: 2 }),
		});
		expect(diagnostics.hasBrowserLiveSubscribers()).toBe(false);
	});

	it("retains only bounded reconnect metadata for doctor without deep recording", async () => {
		const clientId = "browser-client";
		const capability = diagnostics.issueBrowserCapability(clientId);
		const candidate = {
			version: 1,
			timestamp: Date.now(),
			kind: "event",
			level: "info",
			name: "browser.runtime_stream_reconnecting",
			context: { clientId: "spoofed", taskId: "private task text" },
		};
		const reconnects = Array.from({ length: 5 }, (_, index) => ({
			...candidate,
			clientSequence: index + 1,
			payload: { attempt: index + 1, delayMs: 500, detail: "private task text" },
		}));
		const records = [
			...reconnects,
			{ ...reconnects[0], clientSequence: 6, name: `${candidate.name}.detail`, essential: true },
			{ ...reconnects[0], clientSequence: 7, kind: "log", essential: true },
			{ ...reconnects[0], clientSequence: 8, kind: "mark", name: "browser.arbitrary" },
			{ ...reconnects[0], clientSequence: 9, payload: { attempt: "private task text", delayMs: 500 } },
		];
		const ingestion = await fetch(`${origin}/api/diagnostics/browser-records`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-quarterdeck-client-id": clientId,
				"x-quarterdeck-diagnostic-capability": capability,
			},
			body: JSON.stringify({ records }),
		});
		expect(ingestion.status).toBe(200);
		expect(await ingestion.json()).toMatchObject({ accepted: 5, highestAcceptedSequence: 9 });
		expect(diagnostics.recorder.getRecordingState().active).toBe(false);
		const retained = diagnostics.getRecords({ source: "browser" });
		expect(retained).toHaveLength(5);
		expect(retained[0]).toMatchObject({
			context: { clientId },
			payload: { data: { attempt: 1, delayMs: 500 } },
		});
		expect(JSON.stringify(retained)).not.toContain("private task text");

		const doctor = await fetch(`${origin}/api/diagnostics/doctor`, {
			method: "POST",
			headers: { "x-quarterdeck-diagnostic-token": diagnostics.instance.getDescriptor().diagnosticToken },
		});
		expect(doctor.status).toBe(200);
		expect(await doctor.json()).toMatchObject({
			findings: expect.arrayContaining([
				expect.objectContaining({
					code: "RUNTIME_STREAM_RECONNECT_LOOP",
					evidenceRecordIds: retained.map((record) => record.id),
				}),
			]),
		});
	});

	it("keeps renderer warnings, errors and project attribution content-free in flight", async () => {
		const clientId = "browser-client";
		const privateText = "private task text";
		const records = [
			{ name: "browser.arbitrary" },
			{ name: privateText, level: "error", kind: "mark" },
			{ name: "browser.project_hydration_cleared", level: "info" },
			{
				name: "browser.project_hydration_applied",
				level: "info",
				context: { projectId: "../other" },
				payload: {
					incomingRevision: 3,
					boardAction: "hydrate",
					hasOptimisticOverlay: false,
					servedFromCache: false,
				},
			},
			{
				name: "browser.project_refresh_failed",
				context: { projectId: "valid-project_2", taskId: privateText },
				payload: { errorClass: "TypeError", detail: privateText },
			},
			{ name: "browser.runtime_message_rejected", payload: { errorClass: privateText } },
			{
				kind: "log",
				level: "error",
				name: "log.console",
				payload: { tag: "console", messageLength: 17, message: privateText, dataSummary: { type: "string" } },
			},
			{ kind: "log", name: privateText, payload: { tag: privateText, messageLength: 4, data: privateText } },
		].map((record, index) => ({
			version: 1,
			timestamp: Date.now(),
			clientSequence: index + 1,
			level: "warn",
			kind: "event",
			context: { projectId: privateText, taskId: privateText },
			payload: { detail: privateText },
			...record,
		}));
		const ingestion = await fetch(`${origin}/api/diagnostics/browser-records`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-quarterdeck-client-id": clientId,
				"x-quarterdeck-diagnostic-capability": diagnostics.issueBrowserCapability(clientId),
			},
			body: JSON.stringify({ records }),
		});
		expect(ingestion.status).toBe(200);
		expect(await ingestion.json()).toMatchObject({ accepted: records.length });
		const capture = await diagnostics.collectCaptureData({ filter: { source: "browser" } });
		expect(JSON.stringify(capture.records)).not.toContain(privateText);
		expect(capture.records.map((record) => record.name)).toEqual([
			"browser.unclassified",
			"browser.unclassified",
			"browser.project_hydration_cleared",
			"browser.project_hydration_applied",
			"browser.project_refresh_failed",
			"browser.runtime_message_rejected",
			"log.console",
			"log.unclassified",
		]);
		expect(capture.records[1]).toMatchObject({ kind: "event", level: "error" });
		expect(capture.records[3]?.context).toEqual({ clientId });
		expect(capture.records[4]).toMatchObject({
			context: { clientId, projectId: "valid-project_2" },
			payload: { data: { errorClass: "TypeError" } },
		});
		expect(capture.records[5]?.payload).toMatchObject({ data: { errorClass: "UnknownError" } });
		expect(capture.records[6]?.payload).toMatchObject({ data: { tag: "console", messageLength: 17 } });
	});

	it("falls back to the crash-surviving journal when live authentication fails", async () => {
		diagnostics.recordEvent("runtime.test_evidence", {}, {}, { essential: true });
		await diagnostics.recorder.flush();
		const instance = {
			descriptor: { ...diagnostics.instance.getDescriptor(), diagnosticToken: "x".repeat(43) },
			descriptorPath: diagnostics.instance.descriptorPath,
			pidAlive: true,
		};

		const capture = await collectDiagnosticCapture(instance, { fallbackToJournal: true });
		expect(capture.records.some((record) => record.name === "runtime.test_evidence")).toBe(true);
		expect(capture.warnings[0]).toContain("journal fallback used");
	});
});
