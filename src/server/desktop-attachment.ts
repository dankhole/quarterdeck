import type { RuntimeOwnerDescriptor } from "../core/api/runtime-management.js";
import { discoverRuntimeOwner } from "./runtime-ownership.js";
import { probeRuntimeProcess } from "./runtime-process-identity.js";

/** Observe only the enrolled owner. Neither endpoint failures nor unavailable local evidence prove loss. */
export function monitorDesktopAttachment(
	owner: Pick<RuntimeOwnerDescriptor, "canonicalStateHome" | "generation" | "process">,
	onLost: () => void,
): () => void {
	let stopped = false;
	let inspecting = false;
	let ticks = 0;
	const stop = () => {
		stopped = true;
		clearInterval(timer);
	};
	const lost = () => {
		if (stopped) return;
		stop();
		onLost();
	};
	const timer = setInterval(() => {
		// ESRCH is decisive. Do not send management credentials to a possibly reused port.
		if (probeRuntimeProcess(owner.process.pid) === "dead") return lost();
		// Backstop PID reuse and release without exit. Native birth checks can be expensive;
		// keep at most one in flight and never let them block the cheap exit probe.
		if (++ticks < 30 || inspecting) return;
		ticks = 0;
		inspecting = true;
		void discoverRuntimeOwner(owner.canonicalStateHome).then(
			(current) => {
				inspecting = false;
				if (
					current &&
					(current.claim.generation !== owner.generation || current.released || current.processState === "dead")
				)
					lost();
			},
			() => {
				inspecting = false;
			},
		);
	}, 1_000);
	timer.unref();
	return stop;
}
