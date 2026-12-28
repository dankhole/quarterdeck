import { app, Tray } from "electron";

const MAX_PRESENTATIONS = 8;

/**
 * Electron 44's WinRT presenter rewrites the Start Menu link and LocalServer32
 * to paths inside the running generation, even on Notification.isSupported().
 * Shell balloons present and activate in-process without changing either target.
 */
export class WindowsNotificationBanners {
	private readonly presentations = new Set<() => void>();

	constructor(private readonly launcher: string) {}

	async show(body: string, click: () => void): Promise<void> {
		// A balloon click has no ID. Give each event its own icon, bounding both
		// pending icon lookups and displayed balloons, oldest presentation first.
		if (this.presentations.size >= MAX_PRESENTATIONS) this.presentations.values().next().value?.();
		let tray: Tray | undefined;
		const clear = () => {
			if (!this.presentations.delete(clear)) return;
			clearTimeout(timeout);
			tray?.destroy();
		};
		this.presentations.add(clear);
		// Windows may suppress a notification without sending balloon-closed.
		const timeout = setTimeout(clear, 60_000);
		try {
			const icon = await app.getFileIcon(this.launcher);
			if (!this.presentations.has(clear)) return;
			tray = new Tray(icon);
			tray.once("balloon-closed", clear);
			tray.once("balloon-click", () => {
				if (!this.presentations.has(clear)) return;
				clear();
				click();
			});
			tray.displayBalloon({ title: "Quarterdeck", content: body, icon, noSound: true, respectQuietTime: true });
		} catch {
			clear();
		}
	}

	clear(): void {
		for (const clear of this.presentations) clear();
	}
}
