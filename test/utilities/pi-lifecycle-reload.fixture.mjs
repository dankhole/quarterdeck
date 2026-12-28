import firstInitialize from "./quarterdeck-lifecycle.mjs";
import reloadedInitialize from "./quarterdeck-lifecycle-reloaded.mjs";

// Two independent ESM module URLs establish the cache-clearing boundary without
// adding dynamic imports to the asset or fixture. The replacement factory runs
// only after the first module's shutdown, as in the pinned Pi reload lifecycle.
const first = new Map();
const second = new Map();
const compactionEvent = "pi-dankhole:compaction-stall";
const listeners = new Map();
const events = {
	on(name, handler) {
		const subscribers = listeners.get(name) ?? new Set();
		listeners.set(name, subscribers);
		subscribers.add(handler);
		return () => subscribers.delete(handler);
	},
	emit(name, payload) {
		for (const handler of listeners.get(name) ?? []) handler(payload);
	},
};
const context = {
	ui: { notify() {} },
	sessionManager: {
		getSessionId: () => "synthetic-pi-session",
		getSessionFile: () => "/synthetic/private-session.jsonl",
	},
	isIdle: () => true,
};
const registry = globalThis[Symbol.for("quarterdeck:pi-hook-delivery:v1")];
const state = registry.get(JSON.stringify([
	process.env.QUARTERDECK_HOOK_PROJECT_ID,
	process.env.QUARTERDECK_HOOK_TASK_ID,
	process.env.QUARTERDECK_HOOK_SESSION_INSTANCE_ID,
]));
async function drain() {
	await state.publicationQueue;
	await state.durableHookQueue;
}
firstInitialize({ on: (name, handler) => first.set(name, handler), events });
await first.get("agent_start")({}, context);
await first.get("agent_end")({ messages: [{ role: "assistant", content: "Synthetic reply before reload" }] }, context);
await first.get("agent_settled")({ aborted: false }, context);
await drain();
const staleStallId = "compaction-before-reload";
if (state.deliveryHandedOff) {
	// The failed settlement already owns the replay lane. Leave a warning
	// open in a different run when Pi shuts down and evaluates the next ESM URL.
	await first.get("session_start")({}, context);
	await first.get("agent_start")({}, context);
	events.emit(compactionEvent, {
		version: 1,
		stallId: staleStallId,
		state: "stalled",
		startedAt: Date.now(),
		thresholdMs: 1,
	});
	await drain();
}
await first.get("session_shutdown")({}, context);
reloadedInitialize({ on: (name, handler) => second.set(name, handler), events });
await second.get("session_start")({}, context);
await second.get("agent_start")({}, context);
if (state.deliveryHandedOff) {
	const fresh = {
		version: 1,
		stallId: "compaction-after-reload",
		state: "stalled",
		startedAt: Date.now(),
		thresholdMs: 1,
	};
	// A fresh timestamp isolates the shared retired-ID fence from the run's
	// epoch check. The old ID must not acquire the replacement run's identity.
	events.emit(compactionEvent, { ...fresh, stallId: staleStallId });
	events.emit(compactionEvent, fresh);
	events.emit(compactionEvent, { ...fresh, state: "ended" });
}
await drain();
await second.get("session_shutdown")({}, context);
console.log(JSON.stringify({ registrySize: registry.size, handoff: state.deliveryHandedOff, unpublished: state.unpublishedRequests.length }));
process.exit(0);
