import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopNotificationSubscriptionOptions } from "../src/notification-subscription.js";
import { DesktopNotifications, type DesktopNotificationsOptions } from "../src/notifications.js";

const mocks = vi.hoisted(() => ({
	play: vi.fn(),
	stopAudio: vi.fn(),
	disposeAudio: vi.fn(),
	audio: vi.fn(),
	native: vi.fn(),
	getFileIcon: vi.fn(),
	tray: vi.fn(),
	show: vi.fn(),
	once: vi.fn(),
	subscription: vi.fn(),
	stopSubscription: vi.fn(),
	refreshFocus: vi.fn(),
	resolveTarget: vi.fn(),
}));
vi.mock("electron", () => ({ Notification: mocks.native, Tray: mocks.tray, app: { getFileIcon: mocks.getFileIcon } }));
vi.mock("../src/notification-audio.js", () => ({ DesktopNotificationAudioPlayer: mocks.audio }));
vi.mock("../src/notification-subscription.js", () => ({ DesktopNotificationSubscription: mocks.subscription }));

describe("desktop notification presentation wiring", () => {
	let presenter: DesktopNotifications;
	let options: DesktopNotificationsOptions;
	let subscription: DesktopNotificationSubscriptionOptions;
	const event = {
		eventType: "review" as const,
		projectId: "project",
		taskId: "task",
		eventId: "edge",
		projectName: "Project",
		volume: 0.4,
	};
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.disposeAudio.mockResolvedValue(undefined);
		mocks.audio.mockImplementation(function AudioPlayerMock() {
			return { play: mocks.play, stop: mocks.stopAudio, dispose: mocks.disposeAudio };
		});
		mocks.native.mockImplementation(function NativeNotificationMock() {
			return { show: mocks.show, once: mocks.once };
		});
		mocks.subscription.mockImplementation(function SubscriptionMock(value) {
			subscription = value;
			return { stop: mocks.stopSubscription, refreshFocus: mocks.refreshFocus, resolveTarget: mocks.resolveTarget };
		});
		options = {
			runtime: {
				origin: "http://127.0.0.1:1234",
				generation: "generation",
				clientToken: "private",
				signal: new AbortController().signal,
			},
			buildId: "build",
			synthetic: false,
			nativeNotifications: true,
			isCurrent: () => true,
			getFocus: () => ({ focused: false, currentProjectId: null }),
			onBadge: vi.fn(),
			onClick: vi.fn(),
			onAudioFailure: vi.fn(),
		};
	});
	afterEach(async () => {
		await presenter?.stop();
		vi.useRealTimers();
	});
	it("dispatches custom audio with actual volume and silent native banners without a renderer", () => {
		presenter = new DesktopNotifications(options);
		subscription.onNotification(event);
		expect(mocks.play).toHaveBeenCalledWith("review", 0.4, event);
		expect(mocks.native).toHaveBeenCalledWith({
			title: "Quarterdeck",
			subtitle: "Project",
			body: "A task is ready for review.",
			silent: true,
		});
		expect(mocks.show).toHaveBeenCalledOnce();
	});
	function startWindowsPresenter() {
		const windowsBannerLauncher = "C:\\Programs\\Quarterdeck\\Quarterdeck.exe";
		const trays: Array<
			EventEmitter & { displayBalloon: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }
		> = [];
		mocks.getFileIcon.mockResolvedValue("icon");
		mocks.tray.mockImplementation(function TrayMock() {
			const tray = Object.assign(new EventEmitter(), { displayBalloon: vi.fn(), destroy: vi.fn() });
			trays.push(tray);
			return tray;
		});
		presenter = new DesktopNotifications({ ...options, windowsBannerLauncher });
		return { trays, windowsBannerLauncher };
	}
	it("routes simultaneous Windows banners independently without the shortcut-writing WinRT presenter", async () => {
		const { trays, windowsBannerLauncher } = startWindowsPresenter();
		const target = { profileId: "profile", itemId: "item" };
		const task = { projectId: "project", taskId: "task" };
		mocks.resolveTarget.mockReturnValue(task);
		subscription.onNotification(event);
		subscription.onWorkNotification?.({ eventId: "a".repeat(64), kind: "direct_ask", target });
		await Promise.resolve();
		expect(mocks.getFileIcon).toHaveBeenCalledWith(windowsBannerLauncher);
		expect(trays[0].displayBalloon).toHaveBeenCalledWith(
			expect.objectContaining({ content: "A task is ready for review.", noSound: true, respectQuietTime: true }),
		);
		expect(trays[1].displayBalloon).toHaveBeenCalledWith(
			expect.objectContaining({
				content: "Someone is asking for your input.",
				noSound: true,
				respectQuietTime: true,
			}),
		);
		expect(mocks.native).not.toHaveBeenCalled();
		trays[1].emit("balloon-click");
		expect(trays[0].destroy).not.toHaveBeenCalled();
		trays[0].emit("balloon-click");
		expect(options.onClick).toHaveBeenNthCalledWith(1, { work: target });
		expect(options.onClick).toHaveBeenNthCalledWith(2, task);
		for (const tray of trays) expect(tray.destroy).toHaveBeenCalledOnce();
	});
	it("bounds Windows presentations and fences clicks after eviction, close, timeout, reset and stop", async () => {
		vi.useFakeTimers();
		const { trays } = startWindowsPresenter();
		for (let i = 0; i < 8; i++) subscription.onNotification(event);
		await Promise.resolve();
		expect(trays).toHaveLength(8);
		subscription.onNotification(event);
		expect(trays[0].destroy).toHaveBeenCalledOnce();
		trays[1].emit("balloon-closed");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(trays).toHaveLength(9);
		for (const tray of trays) expect(tray.destroy).toHaveBeenCalledOnce();
		for (const reset of [() => subscription.onPresentationReset?.(), () => presenter.stop()]) {
			subscription.onNotification(event);
			await Promise.resolve();
			subscription.onNotification(event);
			await reset();
		}
		expect(trays).toHaveLength(11);
		for (const tray of trays) {
			expect(tray.destroy).toHaveBeenCalledOnce();
			tray.emit("balloon-click");
		}
		expect(options.onClick).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});
	it("shows a silent Work banner and sends the matching Work click target without task audio", () => {
		presenter = new DesktopNotifications(options);
		const target = { profileId: "profile", itemId: "item" };
		subscription.onWorkNotification?.({ eventId: "a".repeat(64), kind: "direct_ask", target });
		expect(mocks.native).toHaveBeenCalledExactlyOnceWith({
			title: "Quarterdeck",
			subtitle: "Work",
			body: "Someone is asking for your input.",
			silent: true,
		});
		expect(mocks.show).toHaveBeenCalledOnce();
		expect(mocks.play).not.toHaveBeenCalled();
		mocks.once.mock.calls[0][1]();
		expect(options.onClick).toHaveBeenCalledExactlyOnceWith({ work: target });
	});

	it("plays custom tones when native banners are unsupported or denied", () => {
		presenter = new DesktopNotifications({ ...options, nativeNotifications: false });
		subscription.onNotification(event);
		subscription.onWorkNotification?.({
			eventId: "a".repeat(64),
			kind: "direct_ask",
			target: { profileId: "profile", itemId: "item" },
		});
		expect(mocks.play).toHaveBeenCalledOnce();
		expect(mocks.native).not.toHaveBeenCalled();
		presenter.stop();
		presenter = new DesktopNotifications(options);
		mocks.show.mockImplementationOnce(() => {
			throw new Error("denied");
		});
		expect(() => subscription.onNotification(event)).toThrow("denied");
		expect(mocks.play).toHaveBeenCalledTimes(2);
	});
	it("cancels playback on presentation reset and disposes both owners on shutdown", () => {
		presenter = new DesktopNotifications(options);
		subscription.onPresentationReset?.();
		expect(mocks.stopAudio).toHaveBeenCalledOnce();
		presenter.stop();
		expect(mocks.disposeAudio).toHaveBeenCalledOnce();
		expect(mocks.stopSubscription).toHaveBeenCalledOnce();
	});
	it("uses simulated playback and suppresses every native banner in synthetic lab launches", () => {
		presenter = new DesktopNotifications({ ...options, synthetic: true });
		subscription.onNotification(event);
		expect(mocks.audio.mock.calls[0][0]).toMatchObject({ enabled: true, playback: expect.any(Object) });
		expect(mocks.play).toHaveBeenCalledWith("review", 0.4, event);
		expect(mocks.native).not.toHaveBeenCalled();
	});
	it("rejects old-runtime events and click navigation after replacement", () => {
		let current = true;
		presenter = new DesktopNotifications({ ...options, isCurrent: () => current });
		subscription.onNotification(event);
		const click = mocks.once.mock.calls[0][1];
		mocks.resolveTarget.mockReturnValue({ projectId: "project", taskId: null });
		click();
		expect(options.onClick).toHaveBeenCalledWith({ projectId: "project", taskId: null });
		current = false;
		click();
		subscription.onNotification(event);
		expect(options.onClick).toHaveBeenCalledOnce();
		expect(mocks.play).toHaveBeenCalledOnce();
	});
	it("awaits audio cleanup before stop resolves, with a bounded quit deadline", async () => {
		vi.useFakeTimers();
		let finish: (() => void) | undefined;
		mocks.disposeAudio.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		presenter = new DesktopNotifications(options);
		const stop = presenter.stop();
		expect(presenter.stop()).toBe(stop);
		const complete = vi.fn();
		void stop.then(complete);
		await vi.advanceTimersByTimeAsync(100);
		expect(complete).not.toHaveBeenCalled();
		finish?.();
		await stop;
		expect(complete).toHaveBeenCalledOnce();
		presenter = new DesktopNotifications(options);
		mocks.disposeAudio.mockImplementationOnce(() => new Promise<void>(() => {}));
		const stalled = presenter.stop();
		await vi.advanceTimersByTimeAsync(2_000);
		await stalled;
		expect(vi.getTimerCount()).toBe(0);
	});
});
