import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createRelay } from "../../relay/relay.js";
import { createPhoneTransport } from "../../src/companion/phone-transport.ts";
import { createCompanionRuntime } from "../../src/companion/runtime.ts";
import { createMobileChangeSubscription } from "../../src/server/mobile-change-subscription.ts";
import { InMemorySessionSummaryStore, TerminalSessionManager } from "../../src/terminal/index.ts";

const phoneOrigin = "https://phone.invalid";
const relayOrigin = "https://relay.invalid";
let localRelay;

// The production gateway and generated phone transport only ever dial this
// disposable loopback relay. No public service, desktop runtime, or provider is used.
function loopback(url) {
	const remote = new URL(url);
	expect(remote.origin).toBe("wss://relay.invalid");
	return `ws://127.0.0.1:${localRelay.server.address().port}${remote.pathname}${remote.search}`;
}

vi.mock("../../src/companion/relay-gateway.js", async (importOriginal) => {
	const original = await importOriginal();
	return {
		...original,
		RelayGateway: class extends original.RelayGateway {
			constructor(adapter) {
				super(adapter, { phone: phoneOrigin, relay: relayOrigin }, (url, options) => new WebSocket(loopback(url), options));
			}
		},
	};
});

// Model the structured-cloned nonextractable device key retained by an actual phone reload.
function stubPhoneStorage() {
	const values = new Map();
	let created = false;
	const database = {
		createObjectStore(name) {
			expect(name).toBe("grant");
		},
		close() {},
		transaction(name) {
			expect(name).toBe("grant");
			const transaction = {
				error: null,
				objectStore() {
					return {
						get(key) {
							const request = { result: structuredClone(values.get(key)) };
							queueMicrotask(() => transaction.oncomplete?.());
							return request;
						},
						put(value, key) {
							expect(value.key).toMatchObject({ extractable: false, usages: ["deriveBits"] });
							values.set(key, structuredClone(value));
							queueMicrotask(() => transaction.oncomplete?.());
							return { result: undefined };
						},
						delete(key) {
							values.delete(key);
							queueMicrotask(() => transaction.oncomplete?.());
							return { result: undefined };
						},
					};
				},
			};
			return transaction;
		},
	};
	vi.stubGlobal("indexedDB", {
		open() {
			const request = { result: database };
			queueMicrotask(() => {
				if (!created) {
					created = true;
					request.onupgradeneeded?.();
				}
				request.onsuccess?.();
			});
			return request;
		},
	});
}

async function mobile(phone, request) {
	const reply = await phone.request("/mobile", request, AbortSignal.timeout(10_000));
	expect(reply.status).toBe(200);
	return reply.json();
}

it("routes runtime mobile changes as opt-in, encrypted content-free hints and restores the subscription after a phone resume", async () => {
	const project = {
		projectId: "synthetic-project",
		repoPath: "C:/synthetic/companion-push",
		displayName: "Synthetic push project",
	};
	const state = {
		repoPath: project.repoPath,
		availability: { status: "available" },
		revision: 1,
		git: { folderOnly: true },
		board: { columns: [] },
		sessions: {},
	};
	const store = new InMemorySessionSummaryStore();
	store.ensureEntry("synthetic-task");
	const terminalManager = new TerminalSessionManager(store);
	const unsubscribeBoard = vi.fn();
	const unsubscribeManagers = vi.fn();
	const subscribeToTerminalManagerChanges = vi.fn((_listener) => unsubscribeManagers);
	const boardCommands = {
		execute: vi.fn(),
		subscribeToCommittedBoardChanges: vi.fn((_listener) => unsubscribeBoard),
	};
	const mobileChanges = createMobileChangeSubscription({
		projectRegistry: {
			listManagedProjects: () => [{ projectId: project.projectId, projectPath: null, terminalManager }],
			subscribeToTerminalManagerChanges,
		},
		boardCommands,
	});
	const subscribeMobileChanges = vi.fn(mobileChanges.subscribe);
	const dirty = vi.fn();
	const resumed = vi.fn();
	let runtime;
	let phone;
	try {
		localRelay = createRelay(phoneOrigin);
		localRelay.server.listen(0, "127.0.0.1");
		await once(localRelay.server, "listening");
		class BrowserSocket extends WebSocket {
			constructor(url) {
				super(loopback(url), { origin: phoneOrigin });
			}
		}
		vi.stubGlobal("WebSocket", BrowserSocket);
		stubPhoneStorage();

		runtime = createCompanionRuntime({
			preference: { enabled: false, save: vi.fn() },
			loadProject: async (id) => (id === project.projectId ? project : null),
			listProjects: async () => [project],
			boardCommands,
			lifecycle: { execute: vi.fn() },
			isClosing: () => false,
			runProjectOperation: (_scope, work) => work(),
			loadState: async (id) => {
				if (id !== project.projectId) throw new Error("Synthetic project missing");
				return state;
			},
			getTerminalManager: async () => ({ attach: vi.fn() }),
			sendInput: vi.fn(),
			subscribeMobileChanges,
		});
		expect(subscribeMobileChanges).toHaveBeenCalledOnce();
		expect(subscribeToTerminalManagerChanges).toHaveBeenCalledOnce();
		expect(boardCommands.subscribeToCommittedBoardChanges).toHaveBeenCalledOnce();

		const manage = runtime.management;
		manage.setTheme("slate");
		await manage.enable({ transport: "relay", generation: manage.status().preferenceGeneration });
		await vi.waitFor(() => expect(manage.status().relayAvailable).toBe(true));
		const invite = await manage.pair({ generation: manage.status().generation });
		phone = createPhoneTransport(relayOrigin, { onDirty: dirty, onResumed: resumed });
		expect((await phone.request("/pair", { token: new URL(invite.url).hash.slice(1) })).status).toBe(200);

		// A normal projects read is compatible with legacy phones but must not silently opt in.
		expect(await mobile(phone, { kind: "projects" })).toEqual({
			kind: "projects",
			theme: "slate",
			projects: [{ projectId: project.projectId, projectToken: expect.any(String), name: project.displayName }],
		});
		store.updatePresentation("synthetic-task", { progressMessage: "Legacy phone must not receive this cue" });
		await new Promise((resolve) => setTimeout(resolve, 650));
		expect(dirty).not.toHaveBeenCalled();

		// The new phone explicitly opts in on its authenticated projects read. A dirty callback
		// has no arguments: task/project/revision/content remain inside the encrypted relay frame.
		expect(await mobile(phone, { kind: "projects", push: true })).toMatchObject({ kind: "projects" });
		for (let index = 0; index < 24; index++)
			store.updatePresentation("synthetic-task", { progressMessage: `Synthetic update ${index}` });
		await vi.waitFor(() => expect(dirty).toHaveBeenCalledTimes(1), { timeout: 3_000 });
		expect(dirty.mock.calls).toEqual([[]]);
		await new Promise((resolve) => setTimeout(resolve, 650));
		expect(dirty).toHaveBeenCalledTimes(1); // burst coalescing

		// The unsolicited cue never replaces ordinary grant-scoped reads.
		expect(await mobile(phone, { kind: "projects" })).toMatchObject({
			kind: "projects",
			projects: [{ projectId: project.projectId, projectToken: expect.any(String) }],
		});
		store.appendCompletedResponse("synthetic-task", { text: "Synthetic completion", capturedAt: Date.now() });
		await vi.waitFor(() => expect(dirty).toHaveBeenCalledTimes(2), { timeout: 3_000 });

		// A socket loss preserves the grant but clears the desktop's socket-local opt-in.
		// The real PhoneTransport resumes, signals the caller, and re-subscribes with a new
		// extended projects read before later hints can be delivered.
		phone.close();
		expect(await mobile(phone, { kind: "projects", push: true })).toMatchObject({ kind: "projects" });
		await vi.waitFor(() => expect(resumed).toHaveBeenCalledOnce());
		store.updatePresentation("synthetic-task", { progressMessage: "Resumed phone update" });
		await vi.waitFor(() => expect(dirty).toHaveBeenCalledTimes(3), { timeout: 5_000 });

		manage.setTheme("gruvbox-dark");
		await vi.waitFor(() => expect(dirty).toHaveBeenCalledTimes(4), { timeout: 3_000 });
		const refreshed = await mobile(phone, { kind: "projects" });
		expect(refreshed.theme).toBe("gruvbox-dark");
		expect(await mobile(phone, { kind: "activity" })).toMatchObject({ kind: "activity", theme: "gruvbox-dark" });
		const { projectId, projectToken } = refreshed.projects[0];
		expect(await mobile(phone, { kind: "snapshot", projectId, projectToken })).toMatchObject({
			kind: "snapshot",
			theme: "gruvbox-dark",
		});

		await runtime.shutdown();
		runtime = undefined;
		expect(unsubscribeBoard).toHaveBeenCalledOnce();
		expect(unsubscribeManagers).toHaveBeenCalledOnce();
		store.updatePresentation("synthetic-task", { progressMessage: "No listener after runtime shutdown" });
		await new Promise((resolve) => setTimeout(resolve, 650));
		expect(dirty).toHaveBeenCalledTimes(4);
	} finally {
		phone?.close();
		await runtime?.shutdown();
		await localRelay?.close();
		localRelay = undefined;
		vi.unstubAllGlobals();
	}
}, 30_000);
