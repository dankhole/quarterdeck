import { app, BrowserWindow } from "electron";
import { startupTypography } from "./startup-typography.js";

/** A static window with no bridge while the admitted app verifies its installed files. */
export function showInstallationProgress(): () => void {
	let window: BrowserWindow | undefined;
	let finished = false;
	void app
		.whenReady()
		.then(async () => {
			if (finished) return;
			window = new BrowserWindow({
				width: 460,
				height: 180,
				title: "Starting Quarterdeck",
				show: false,
				resizable: false,
				closable: false,
				backgroundColor: "#24292e",
				webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
			});
			window.removeMenu();
			const html = `<style>${startupTypography}h1{font-size:1rem;margin:0}</style><body style="padding:24px;color:#e6edf3;background:#24292e"><main role="status"><h1>Starting Quarterdeck</h1><p>Verifying the desktop installation…</p></main></body>`;
			await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
			if (!finished && !window.isDestroyed()) window.show();
		})
		.catch(() => undefined);
	return () => {
		finished = true;
		if (window && !window.isDestroyed()) window.destroy();
	};
}
