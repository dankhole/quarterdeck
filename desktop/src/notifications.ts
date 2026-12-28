import { Notification } from "electron";
import type { WorkNotificationKind } from "../../src/core/api/work-notification.js";
import type { DesktopNotificationNavigation } from "../../src/shared/desktop-bridge-contract.js";
import type { NotificationToneEventType } from "../../src/shared/notification-tones.js";
import { DesktopNotificationAudioPlayer } from "./notification-audio.js";
import { SimulatedNotificationTonePlayback } from "./notification-audio-playback.js";
import {
	DesktopNotificationSubscription,
	type DesktopNotificationSubscriptionOptions,
} from "./notification-subscription.js";
import { WindowsNotificationBanners } from "./windows-notification-banners.js";

export interface DesktopNotificationsOptions
	extends Pick<
		DesktopNotificationSubscriptionOptions,
		"runtime" | "buildId" | "getFocus" | "onBadge" | "createSocket"
	> {
	synthetic: boolean;
	nativeNotifications: boolean;
	windowsBannerLauncher?: string;
	isCurrent: () => boolean;
	onClick: (target: DesktopNotificationNavigation) => void;
	onAudioFailure: (eventType: NotificationToneEventType) => void;
}

const workNotificationBody: Record<WorkNotificationKind, string> = {
	pr_blocked: "A pull request needs your attention.",
	direct_ask: "Someone is asking for your input.",
	review_requested: "A pull request needs your review.",
	review_ready: "A review suggestion is ready.",
	incident_assigned: "An incident is assigned to you.",
	monitor_alert: "A monitor is alerting.",
	build_failed: "A build failed.",
	meeting_soon: "A meeting is starting soon.",
};

/** Main owns custom tones independently from renderer health and macOS banner permission. */
export class DesktopNotifications {
	private readonly audio: DesktopNotificationAudioPlayer;
	private readonly windowsBanners?: WindowsNotificationBanners;
	private readonly subscription: DesktopNotificationSubscription;
	private disposal: Promise<void> | null = null;

	constructor(options: DesktopNotificationsOptions) {
		this.audio = new DesktopNotificationAudioPlayer({
			enabled: options.synthetic || process.platform === "darwin",
			signal: options.runtime.signal,
			playback: options.synthetic ? new SimulatedNotificationTonePlayback(options.runtime) : undefined,
			onFailure: options.onAudioFailure,
		});
		if (options.windowsBannerLauncher)
			this.windowsBanners = new WindowsNotificationBanners(options.windowsBannerLauncher);
		const showBanner = (subtitle: string, body: string, target: () => DesktopNotificationNavigation) => {
			if (options.synthetic || !options.nativeNotifications || !options.isCurrent()) return;
			const click = () => {
				if (options.isCurrent()) options.onClick(target());
			};
			if (this.windowsBanners) {
				void this.windowsBanners.show(body, click);
				return;
			}
			const notification = new Notification({ title: "Quarterdeck", subtitle, body, silent: true });
			notification.once("click", click);
			notification.show();
		};
		this.subscription = new DesktopNotificationSubscription({
			...options,
			onPresentationReset: () => {
				this.windowsBanners?.clear();
				this.audio.stop();
			},
			onNotification: (event) => {
				if (!options.isCurrent()) return;
				this.audio.play(event.eventType, event.volume, event);
				const body = {
					permission: "A task needs your input.",
					review: "A task is ready for review.",
					failure: "A task needs attention.",
				}[event.eventType];
				showBanner(event.projectName, body, () => this.subscription.resolveTarget(event));
			},
			onWorkNotification: (event) =>
				showBanner("Work", workNotificationBody[event.kind], () => ({ work: event.target })),
		});
	}

	refreshFocus(): void {
		this.subscription.refreshFocus();
	}

	stop(): Promise<void> {
		if (this.disposal) return this.disposal;
		this.subscription.stop();
		this.windowsBanners?.clear();
		// Guarded quit awaits asset cleanup, including preparation already in flight.
		// A stalled filesystem must not indefinitely retain the app's quit lease.
		let timer: ReturnType<typeof setTimeout>;
		this.disposal = Promise.race([
			this.audio.dispose(),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, 2_000);
			}),
		]).finally(() => clearTimeout(timer));
		return this.disposal;
	}
}
