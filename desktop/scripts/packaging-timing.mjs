import { performance } from "node:perf_hooks";

export function startPackagingTimer(label) {
	const start = performance.now();
	return () => {
		console.log(`[desktop package] ${label}: ${((performance.now() - start) / 1000).toFixed(2)}s`);
	};
}
