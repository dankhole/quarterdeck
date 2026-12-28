import { join } from "node:path";
import type { Page } from "playwright-core";
import type { DesktopLabDriver } from "./desktop-driver";
import type { DesktopMenuEvaluationModule } from "./desktop-evaluation-types";
import { readDesktopTaskSession } from "./desktop-session-evidence";
import { agentTerminalInput } from "./desktop-terminal-locators";
import { writeJsonAtomic } from "./paths";

// Referenced only inside Playwright's renderer callbacks; the harness runs in Node.
declare const document: { readonly activeElement: unknown };

/** Test renderer focus, typed menu commands and PTY delivery, not physical accelerators. */
export async function exerciseWindowsTerminalFocus(page: Page, driver: DesktopLabDriver, taskId: string) {
	const input = agentTerminalInput(page);
	const settings = page.getByRole("dialog", { name: "Settings", exact: true });
	const newTask = page.getByRole("dialog", { name: "New task", exact: true });
	const stateHome = driver.fixture.config.stateHome;
	const projectId = decodeURIComponent(new URL(page.url()).pathname.split("/").filter(Boolean)[0] ?? "");
	const initial = await readDesktopTaskSession(stateHome, taskId);
	if (!projectId || !initial?.sessionInstanceId || !initial.pid)
		throw new Error("Terminal focus test lacks an owned task PTY.");
	// Return from another main view; do not focus the terminal through its locator.
	await page.getByRole("button", { name: "Files", exact: true }).click();
	await input.waitFor({ state: "hidden" });
	// Hiding the terminal alone could mean only the deferred loading notice mounted.
	await page.getByLabel("Filter loaded files", { exact: true }).waitFor({ state: "visible" });
	await page.getByRole("button", { name: "Terminal", exact: true }).click();
	const inputElement = await input.elementHandle();
	const waitForChatFocus = () =>
		page.waitForFunction((element) => element === document.activeElement, inputElement, { timeout: 5_000 });
	const probe = async (stage: "after-open" | "after-new-task" | "after-settings") => {
		const marker = `chat-focus-${stage}`;
		const fence = driver.sockets.terminalOutputFence(
			projectId,
			taskId,
			new RegExp(`AGENT LAB LOCAL ACTION: ${marker}\\b`, "u"),
		);
		try {
			await page.keyboard.type("/local-action ");
			await page.keyboard.press("c"); // Exercise the unmodified former New Task shortcut as real keyboard input.
			await page.keyboard.type(marker.slice(1));
			await page.keyboard.press("Enter");
			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline) {
				const receipt = fence.receipt();
				if (receipt !== null) return receipt;
				await page.waitForTimeout(100);
			}
			throw new Error(`No PTY output acknowledgement for ${stage}.`);
		} finally {
			fence.dispose();
		}
	};
	const openAndDismiss = async (menuId: string, dialog: typeof settings) => {
		await driver.app.evaluate(({ Menu }: DesktopMenuEvaluationModule, id) => {
			const item = Menu.getApplicationMenu()?.getMenuItemById(id);
			if (!item?.enabled) throw new Error(`Native menu command ${id} is unavailable.`);
			item.click(item, undefined, { triggeredByAccelerator: false });
		}, menuId);
		await dialog.waitFor({ state: "visible" });
		await page.waitForFunction((element) => element.contains(document.activeElement), await dialog.elementHandle(), {
			timeout: 5_000,
		});
		await page.keyboard.press("Escape");
		await dialog.waitFor({ state: "hidden" });
		await waitForChatFocus();
	};
	await waitForChatFocus();
	const opened = await probe("after-open");
	await openAndDismiss("desktop.newTask", newTask);
	const afterNewTask = await probe("after-new-task");
	await openAndDismiss("desktop.settings", settings);
	const afterSettings = await probe("after-settings");
	const current = await readDesktopTaskSession(stateHome, taskId);
	if (
		current?.sessionInstanceId !== initial.sessionInstanceId ||
		current.pid !== initial.pid ||
		afterNewTask <= opened ||
		afterSettings <= afterNewTask
	) {
		throw new Error("Navigation or a dialog changed the terminal PTY or reset its output receipts.");
	}
	await writeJsonAtomic(join(driver.fixture.manifest.artifactDir, "windows-terminal-focus.json"), {
		taskId,
		sessionInstanceId: initial.sessionInstanceId,
		pid: initial.pid,
		afterOpenReceipt: opened,
		afterNewTaskReceipt: afterNewTask,
		afterSettingsReceipt: afterSettings,
		sameRendererInput: true,
	});
}
