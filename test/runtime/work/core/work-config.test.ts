import { randomUUID } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import {
	buildSparseGlobalConfigPayload,
	getGlobalConfigDefaults,
	mergeGlobalConfigFields,
	normalizeGlobalConfigFields,
} from "../../../../src/config/global-config-fields.js";
import { runtimeConfigResponseSchema, runtimeConfigSaveRequestSchema } from "../../../../src/core/api/config.js";
import {
	QUARTERDECK_DESKTOP_ORIGIN,
	QUARTERDECK_DESKTOP_TOKEN_HEADER,
} from "../../../../src/core/api/desktop-runtime-protocol.js";
import { getQuarterdeckRuntimePort } from "../../../../src/core/runtime-endpoint.js";
import { RuntimeClientAccess } from "../../../../src/server/runtime-client-access.js";
import { runtimeAppRouter } from "../../../../src/trpc/app-router.js";

it("requires desktop credentials for Work even when a management or scoped hook request is otherwise accepted", async () => {
	const generation = randomUUID();
	const epoch = new Date(0).toISOString();
	const verifyManagementToken = vi.fn(() => true);
	const access = new RuntimeClientAccess({
		generation,
		management: {
			verifyManagementToken,
			getPublicDescriptor: () => ({
				version: 1,
				generation,
				canonicalStateHome: "/example",
				process: { pid: 1, creationIdentity: "example" },
				status: "ready",
				endpoint: null,
				quarterdeckVersion: "example",
				runtimeProtocolVersion: 16,
				managementProtocolVersion: 1,
				capabilities: { transportVersion: 1, desktopProxy: true, desktopBridgeVersion: 1 },
				startedAt: epoch,
				readyAt: epoch,
			}),
		},
	});
	const socket = new Socket();
	Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
	const request = new IncomingMessage(socket);
	request.method = "POST";
	request.headers = {
		authorization: `Bearer ${"m".repeat(43)}`,
		host: `127.0.0.1:${getQuarterdeckRuntimePort()}`,
		origin: QUARTERDECK_DESKTOP_ORIGIN,
	};
	const send = async (path: string) => {
		const response = new ServerResponse(request);
		const ended = await access.handleHttpRequest(request, response, new URL(`http://example.com${path}`));
		return { ended, status: response.statusCode };
	};
	try {
		await expect(send("/api/trpc/hooks.ingest")).resolves.toMatchObject({ ended: false });
		await expect(send("/api/trpc/work.getState")).resolves.toEqual({ ended: true, status: 401 });
		await expect(send("/api/trpc/hooks.ingest,work.getState")).resolves.toEqual({ ended: true, status: 401 });
		expect(verifyManagementToken).not.toHaveBeenCalled();
		const rendererToken = "d".repeat(43);
		access.registerDesktopClient(rendererToken);
		request.headers[QUARTERDECK_DESKTOP_TOKEN_HEADER] = rendererToken;
		await expect(send("/api/trpc/work.getState")).resolves.toMatchObject({ ended: false });
	} finally {
		socket.destroy();
	}
});

it("defaults Work off, persists explicit global changes, and accepts older config responses", () => {
	const initial = normalizeGlobalConfigFields(null);
	expect(initial.workEnabled).toBe(false);
	expect(buildSparseGlobalConfigPayload(getGlobalConfigDefaults(), null)).not.toHaveProperty("workEnabled");
	const enabled = mergeGlobalConfigFields(initial, runtimeConfigSaveRequestSchema.parse({ workEnabled: true }));
	expect(buildSparseGlobalConfigPayload(enabled, null)).toMatchObject({ workEnabled: true });
	const disabled = mergeGlobalConfigFields(enabled, runtimeConfigSaveRequestSchema.parse({ workEnabled: false }));
	expect(buildSparseGlobalConfigPayload(disabled, { workEnabled: true })).toMatchObject({ workEnabled: false });
	expect(runtimeConfigResponseSchema.shape.workEnabled.parse(undefined)).toBe(false);
});

it("mounts the Work surface under the global work prefix", () => {
	const mounted = Object.keys(runtimeAppRouter._def.procedures)
		.filter((key) => key.startsWith("work."))
		.map((key) => key.slice(5))
		.sort();
	expect(mounted).toEqual(
		[
			"getState",
			"setVisibility",
			"setActiveProfile",
			"createProfile",
			"getProfile",
			"saveProfile",
			"deleteProfile",
			"setProfilePaused",
			"exportProfileTemplate",
			"setCredential",
			"clearCredential",
			"startDeviceLogin",
			"startBrowserLogin",
			"pollDeviceLogin",
			"cancelDeviceLogin",
			"testConnection",
			"listItems",
			"getItem",
			"markSeen",
			"updateItemState",
			"createWaiting",
			"refresh",
			"requestSuggestion",
			"listSuggestions",
			"addNoiseRule",
			"cancelSuggestion",
			"proposeAction",
			"updateAction",
			"approveAction",
			"discardAction",
			"resolveUnknownAction",
			"listJiraTransitions",
			"linkTask",
			"unlinkTask",
			"buildTaskDraft",
			"taskLinks",
			"feedback",
			"actionHistory",
			"deleteAllData",
		].sort(),
	);
});
