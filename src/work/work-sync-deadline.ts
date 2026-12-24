export const WORK_SYNC_CHECKPOINT_MS = 270_000;
export const WORK_SYNC_LIMIT_MS = 300_000;

/** Fences a connector that does not settle after its soft abort without leaving an abort listener behind. */
export async function settleWorkSync<T>(pending: Promise<T>, hardStop: AbortSignal): Promise<T | null> {
	let finish: (value: null) => void = () => {};
	const timeout = new Promise<null>((resolve) => {
		finish = resolve;
	});
	const onAbort = () => finish(null);
	hardStop.addEventListener("abort", onAbort, { once: true });
	if (hardStop.aborted) onAbort();
	try {
		return await Promise.race([pending, timeout]);
	} finally {
		hardStop.removeEventListener("abort", onAbort);
	}
}
