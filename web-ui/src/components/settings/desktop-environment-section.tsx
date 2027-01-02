import { Button } from "@/components/ui/button";
import { SettingsCheckbox, SettingsControlRow } from "@/components/ui/settings-controls";
import { useRememberedTaskAgentId } from "@/hooks/settings/use-remembered-task-agent";
import { useDesktopEnvironmentControls } from "@/providers/desktop-environment-provider";
import { invalidateRuntimeConfig } from "@/runtime/runtime-config-invalidation";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { getTaskAgentShortLabel, resolveTaskAgentChoice, taskAgentAvailabilityLabel } from "@/utils/task-agent-display";
import { shellImportGuidance } from "../../../../src/shared/desktop-environment-guidance";

const SOURCE_LABELS = {
	inherited: "App launch",
	"login-shell": "Login shell",
	fallback: "App launch and common executable folders",
	unresolved: "Not resolved yet",
} as const;

export function DesktopEnvironmentSection({ config }: { config: RuntimeConfigResponse | null }): React.ReactElement {
	const rememberedAgentId = useRememberedTaskAgentId();
	const { preferred } = resolveTaskAgentChoice(config, rememberedAgentId);
	const { snapshot, busy, error, message, request, retryRead } = useDesktopEnvironmentControls();
	const preferences = snapshot?.preferences;
	const desktopOwned = snapshot && snapshot.ownership !== "attached";
	const canRecheck = config?.agents.some(
		(agent) => agent.availabilityReason === "probe_failed" || agent.availabilityReason === "probe_timeout",
	);
	const disabled = busy || !preferences || !desktopOwned;
	const supportsShellImport = snapshot?.supportsLoginShellImport !== false;
	const unapplied =
		preferences &&
		((supportsShellImport &&
			snapshot.appliedImportLoginShellEnvironment !== preferences.importLoginShellEnvironment) ||
			JSON.stringify(snapshot.appliedDirectories) !== JSON.stringify(preferences.extraExecutableDirectories));

	return (
		<section className="space-y-4 text-sm leading-6" aria-labelledby="desktop-environment-heading">
			<h3 id="desktop-environment-heading" className="m-0 kb-meta-text text-[13px] font-ui">
				Executable discovery
			</h3>
			{config?.agents.length ? (
				<ul aria-label="Agent availability" className="m-0 flex flex-wrap gap-x-5 gap-y-1 p-0 list-none">
					{config.agents.map((agent) => (
						<li key={agent.id}>
							{getTaskAgentShortLabel(agent.id)}{" "}
							<span className={agent.installed ? "text-text-secondary" : "text-readable-status-orange"}>
								{taskAgentAvailabilityLabel(agent)}
							</span>
						</li>
					))}
				</ul>
			) : null}
			{preferred && !preferred.installed ? (
				<div role="status">
					<p className="m-0 text-text-primary">
						{rememberedAgentId
							? `${preferred.label} is still your saved choice for new tasks.`
							: `${preferred.label} is still selected.`}
					</p>
					<p className="mt-1 mb-0 text-readable-status-orange">
						{preferred.statusMessage ?? "Quarterdeck couldn’t verify this agent. Check its installation."}
					</p>
				</div>
			) : null}
			{desktopOwned && snapshot.failureReason ? (
				<div role="status">
					<p className="m-0 text-readable-status-orange">{shellImportGuidance[snapshot.failureReason]}</p>
					<p className="mt-1 mb-0 text-text-primary">
						{preferred?.installed
							? `Quarterdeck found ${preferred.label}. `
							: "Quarterdeck checked common executable folders instead. "}
						Settings exported only by your shell weren’t imported.
					</p>
				</div>
			) : null}
			{canRecheck || desktopOwned ? (
				<div className="flex flex-wrap items-center gap-2">
					{canRecheck ? (
						<Button size="sm" disabled={busy} onClick={invalidateRuntimeConfig}>
							Check agents again
						</Button>
					) : null}
					{desktopOwned ? (
						<>
							<Button size="sm" disabled={disabled} onClick={() => void request({ kind: "add-folders" })}>
								Add folders…
							</Button>
							<Button size="sm" disabled={busy} onClick={() => void request({ kind: "refresh" })}>
								Refresh environment now
							</Button>
						</>
					) : null}
				</div>
			) : null}
			{!snapshot && error ? (
				<Button size="sm" disabled={busy} onClick={retryRead}>
					Retry reading settings
				</Button>
			) : null}
			{snapshot?.ownership === "attached" ? (
				<p className="text-text-secondary">
					This runtime belongs to the CLI. Change its shell environment and restart the owning CLI to apply it.
				</p>
			) : null}
			{desktopOwned ? (
				<>
					<p className="text-text-secondary mt-2 mb-0">
						For a missing command, add its executable folder and refresh. Refresh restarts the runtime and asks
						before stopping live sessions.
					</p>
					<div className="settings-row">
						{supportsShellImport && (
							<SettingsControlRow
								id="desktop-import-login-shell"
								label="Import login-shell environment (saves immediately)"
								description="Import exported settings such as LiteLLM at startup and refresh. Shell startup files may request folder or Keychain access. Common executable folders are checked either way."
								disabled={disabled}
							>
								{(control) => (
									<SettingsCheckbox
										{...control}
										checked={preferences?.importLoginShellEnvironment ?? false}
										onCheckedChange={(enabled) => void request({ kind: "set-login-shell-import", enabled })}
									/>
								)}
							</SettingsControlRow>
						)}
						<p className="text-text-secondary mt-4 mb-0">
							Environment changes save immediately, separately from Save changes. Cancel will not undo them.
							Refresh or restart to apply changes.
						</p>
						<p className="text-text-secondary my-2">
							Current source: {SOURCE_LABELS[snapshot.source]}.
							{unapplied ? " Saved changes have not been applied." : ""}
						</p>
					</div>
					{preferences?.extraExecutableDirectories.length ? (
						<div className="mt-4 border-t border-border pt-4">
							<h3 className="mt-0 mb-2 kb-meta-text text-[13px] font-ui">Extra executable folders</h3>
							<ul className="list-disc pl-5 text-text-secondary font-mono text-sm leading-6 break-all">
								{preferences.extraExecutableDirectories.map((directory) => (
									<li key={directory}>{directory}</li>
								))}
							</ul>
							<Button size="sm" disabled={busy} onClick={() => void request({ kind: "reset-folders" })}>
								Reset folders now
							</Button>
						</div>
					) : null}
					{!preferences ? (
						<div className="mt-6 border-t border-border pt-6">
							<p className="mt-0 text-status-orange">
								Saved environment settings could not be read. Reset clears saved folders and disables shell
								import.
							</p>
							<Button size="sm" disabled={busy} onClick={() => void request({ kind: "reset-preferences" })}>
								Reset environment settings now
							</Button>
						</div>
					) : null}
				</>
			) : null}
			{busy && snapshot ? (
				<p role="status" className="text-text-secondary mt-2">
					Updating environment settings…
				</p>
			) : null}
			{message ? (
				<p role="status" className="text-text-secondary mt-2">
					{message}
				</p>
			) : null}
			{error ? (
				<p role="alert" className="text-readable-status-red mt-2">
					{error}
				</p>
			) : null}
		</section>
	);
}
