import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { getAppTheme, subscribeAppTheme } from "./app-theme";
import type { AppThemeId } from "./theme-catalog";

// Keep writes in selection order, including when a stream reconnects during a write.
let pending = Promise.resolve();

async function publish(theme: AppThemeId): Promise<void> {
	await getRuntimeTrpcClient(null).runtime.companionSetTheme.mutate(theme);
}

export function followDesktopTheme(): () => void {
	const sync = () => {
		const theme = getAppTheme();
		pending = pending
			.then(() => publish(theme))
			.catch(() => {
				// Appearance is local first. The next change or runtime reconnect publishes again.
			});
	};
	sync();
	return subscribeAppTheme(sync);
}
