// Private, allowlisted preload channels. No renderer-provided channel names reach IPC.
export const DESKTOP_COMPARE_OPEN_CHANNEL = "quarterdeck:desktop-open-compare:v1";
export const DESKTOP_BOOTSTRAP_CHANNEL = "quarterdeck:desktop-bootstrap:v1";
export const DESKTOP_WINDOW_FULLSCREEN_CHANNEL = "quarterdeck:desktop-window-fullscreen:v1";
export const DESKTOP_CLASSIC_STYLE_CHANNEL = "quarterdeck:desktop-classic-style:v1";

export interface DesktopWindowFullscreen {
	documentId: string;
	fullscreen: boolean;
}

export const DESKTOP_COMMAND_CHANNEL = "quarterdeck:desktop-command:v1";
export const DESKTOP_PROJECT_OPEN_CHANNEL = "quarterdeck:desktop-project-open:v1";
export const DESKTOP_PREFLIGHT_CHANNEL = "quarterdeck:desktop-preflight:v1";
export const DESKTOP_PREFLIGHT_REPLY_CHANNEL = "quarterdeck:desktop-preflight-reply:v1";
export const DESKTOP_DRAFT_SAVE_CHANNEL = "quarterdeck:desktop-save-editor-draft:v1";
export const DESKTOP_PREFLIGHT_RELEASE_CHANNEL = "quarterdeck:desktop-preflight-release:v1";
export const DESKTOP_AVAILABILITY_CHANNEL = "quarterdeck:desktop-command-availability:v1";
export const DESKTOP_NOTIFICATION_CONTEXT_CHANNEL = "quarterdeck:desktop-notification-context:v1";
export const DESKTOP_NOTIFICATION_TARGET_CHANNEL = "quarterdeck:desktop-notification-target:v1";
export const DESKTOP_UPDATE_SNAPSHOT_CHANNEL = "quarterdeck:desktop-update-snapshot:v1";
export const DESKTOP_UPDATE_SUBSCRIPTION_CHANNEL = "quarterdeck:desktop-update-subscription:v1";
export const DESKTOP_UPDATE_INTENT_CHANNEL = "quarterdeck:desktop-update-intent:v1";
export const DESKTOP_ENVIRONMENT_SNAPSHOT_CHANNEL = "quarterdeck:desktop-environment-snapshot:v1";
export const DESKTOP_ENVIRONMENT_INTENT_CHANNEL = "quarterdeck:desktop-environment-intent:v1";
