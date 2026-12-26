import { performance } from "node:perf_hooks";
import { debuglog } from "node:util";

// NODE_DEBUG=quarterdeck-install writes phase durations to stderr, never CLI JSON.
const debug = debuglog("quarterdeck-install");

export async function timeWindowsDesktopPhase<T>(phase: string, run: () => Promise<T>): Promise<T> {
	if (!debug.enabled) return run();
	const started = performance.now();
	try {
		return await run();
	} finally {
		debug("%s: %d ms", phase, Math.round(performance.now() - started));
	}
}
