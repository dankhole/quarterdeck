import { createConnection } from "node:net";
import { openLiveSettingsPeer } from "./live-settings-wire.js";

const ENV_NAME = "QUARTERDECK_PI_LIVE_SETTINGS";
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const PROVIDER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MODEL = /^[a-zA-Z0-9@~][a-zA-Z0-9._:/@~+-]{0,255}$/;
const MAX_COMMANDS = 1024;

function record(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value, keys) {
	return record(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validValue(value) {
	return exactKeys(value, ["agentId", "provider", "model", "thinking"]) &&
		value.agentId === "pi" && typeof value.provider === "string" && PROVIDER.test(value.provider) &&
		typeof value.model === "string" && MODEL.test(value.model) && THINKING_LEVELS.has(value.thinking);
}

function currentValue(pi, ctx) {
	const model = ctx.model;
	const thinking = pi.getThinkingLevel();
	const value = { agentId: "pi", provider: model?.provider, model: model?.id, thinking };
	return validValue(value) ? value : undefined;
}

function sameValue(left, right) {
	return left.agentId === right.agentId && left.provider === right.provider &&
		left.model === right.model && left.thinking === right.thinking;
}

function validCommand(message) {
	return record(message) && typeof message.id === "string" && message.id.length > 0 && message.id.length <= 128 &&
		typeof message.resumeSessionId === "string" && message.resumeSessionId.length > 0 &&
		message.resumeSessionId.length <= 512 &&
		(message.change === undefined
			? exactKeys(message, ["id", "resumeSessionId"])
			: exactKeys(message, ["id", "resumeSessionId", "change"]) &&
				exactKeys(message.change, ["expected", "choice"]) &&
				validValue(message.change.expected) && validValue(message.change.choice));
}

function validConfig(value) {
	return exactKeys(value, ["port", "token", "serverToken"]) &&
		Number.isInteger(value.port) && value.port >= 1 && value.port <= 65535 &&
		value.token !== value.serverToken &&
		["token", "serverToken"].every((key) =>
			typeof value[key] === "string" && /^[A-Za-z0-9_-]{22,512}$/.test(value[key]));
}

/** Optional, launch-scoped control plane. Never starts a process, changes defaults, or affects lifecycle delivery. */
export function activatePiLiveSettings(pi) {
	// Consume before any session hook or inherited subprocess can read this capability.
	const encoded = process.env[ENV_NAME];
	delete process.env[ENV_NAME];
	if (!encoded) return;
	let config;
	try {
		config = JSON.parse(encoded);
	} catch {
		return;
	}
	if (!validConfig(config)) return;

	let socket;
	let peer;
	let context;
	let started = false;
	let closed = false;
	let authenticated = false;
	let inFlight = false;
	const seen = new Set();

	function close() {
		if (closed) return;
		closed = true;
		context = undefined;
		peer?.close();
		socket?.destroy();
	}

	function send(id, status, current) {
		if (closed || !authenticated || !peer || socket?.destroyed) return;
		try {
			peer.send({ id, status, ...(current ? { current } : {}) });
		} catch {
			close();
		}
	}

	async function handleCommand(message) {
		// A missing/invalid session identity gets a definite rejection if the
		// request has an addressable ID. An unaddressable or duplicate request
		// cannot be answered safely and retires this launch's control channel.
		if (!record(message) || typeof message.id !== "string" ||
			message.id.length === 0 || message.id.length > 128 ||
			seen.has(message.id) || seen.size >= MAX_COMMANDS) {
			close();
			return;
		}
		seen.add(message.id);
		if (!validCommand(message)) {
			send(message.id, "rejected");
			return;
		}
		if (inFlight) {
			send(message.id, "busy");
			return;
		}
		inFlight = true;
		try {
			const ctx = context;
			if (closed || !ctx || ctx.sessionManager.getSessionId() !== message.resumeSessionId) {
				send(message.id, "rejected");
				return;
			}
			if (typeof ctx.isIdle !== "function" || typeof ctx.hasPendingMessages !== "function" ||
				!Array.isArray(ctx.scopedModels) || typeof ctx.modelRegistry?.find !== "function" ||
				typeof pi.getThinkingLevel !== "function" || typeof pi.setModel !== "function" ||
				typeof pi.setThinkingLevel !== "function") {
				send(message.id, "unsupported");
				return;
			}
			const before = currentValue(pi, ctx);
			if (!before) {
				send(message.id, "unknown");
				return;
			}
			if (!ctx.isIdle() || ctx.hasPendingMessages()) {
				send(message.id, "busy", before);
				return;
			}
			if (!message.change) {
				send(message.id, "ready", before);
				return;
			}
			if (!sameValue(before, message.change.expected)) {
				send(message.id, "rejected", before);
				return;
			}
			const choice = message.change.choice;
			const model = ctx.modelRegistry.find(choice.provider, choice.model);
			const scoped = ctx.scopedModels.find((entry) =>
				entry.model?.provider === choice.provider && entry.model?.id === choice.model);
			if (!model || (ctx.scopedModels.length && (!scoped ||
				(scoped.thinkingLevel && scoped.thinkingLevel !== choice.thinking)))) {
				send(message.id, "rejected", before);
				return;
			}
			// A new provider can check auth asynchronously. A failed check cannot be
			// treated as an applied change; a thrown call may be ambiguous.
			if (before.provider !== choice.provider || before.model !== choice.model) {
				const accepted = await pi.setModel(model);
				if (closed || context !== ctx) return;
				if (accepted === false) {
					send(message.id, "rejected", currentValue(pi, ctx));
					return;
				}
			}
			if (closed || context !== ctx || ctx.sessionManager.getSessionId() !== message.resumeSessionId ||
				!ctx.isIdle() || ctx.hasPendingMessages()) {
				send(message.id, "unknown", currentValue(pi, ctx));
				return;
			}
			// A native model switch can await authentication and extension callbacks.
			// Never apply a thinking level to a different model selected in the meantime.
			if (ctx.model?.provider !== choice.provider || ctx.model?.id !== choice.model) {
				send(message.id, "unknown", currentValue(pi, ctx));
				return;
			}
			if (pi.getThinkingLevel() !== choice.thinking) pi.setThinkingLevel(choice.thinking);
			const effective = currentValue(pi, ctx);
			if (closed || context !== ctx || ctx.sessionManager.getSessionId() !== message.resumeSessionId ||
				!ctx.isIdle() || ctx.hasPendingMessages()) {
				send(message.id, "unknown", effective);
				return;
			}
			send(message.id, effective && sameValue(effective, choice) ? "ready" : "unknown", effective);
		} catch {
			// Pi 1.11 may throw instead of returning false on missing authentication.
			// An exception can also occur after a partial native change; do not claim success.
			let current;
			try {
				if (!closed && context?.sessionManager.getSessionId() === message.resumeSessionId)
					current = currentValue(pi, context);
			} catch { /* The native state is unavailable. */ }
			send(message.id, "unknown", current);
		} finally {
			inFlight = false;
		}
	}

	function receive(message) {
		if (closed) return;
		if (!authenticated) {
			// A reused port is not proof of this launch's runtime: its first reply
			// must independently prove possession of the server-only capability.
			if (!exactKeys(message, ["serverToken"]) || message.serverToken !== config.serverToken) {
				close();
				return;
			}
			authenticated = true;
			return;
		}
		void handleCommand(message);
	}

	pi.on("session_start", (_event, ctx) => {
		if (started || closed) return;
		started = true;
		context = ctx;
		try {
			socket = createConnection({ host: "127.0.0.1", port: config.port });
			socket.unref();
			socket.on("close", close);
			socket.on("error", close);
			peer = openLiveSettingsPeer(socket, receive);
			socket.once("connect", () => {
				if (closed) return;
				try { peer.send({ token: config.token }); } catch { close(); }
			});
		} catch {
			close();
		}
	});
	pi.on("session_shutdown", close);
}
