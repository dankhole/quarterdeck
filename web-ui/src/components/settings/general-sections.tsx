// Settings sections: diagnostics, editor, branches, and troubleshooting.
import { Button } from "@/components/ui/button";
import { SettingsSwitch } from "@/components/ui/settings-controls";
import {
	FILE_EDITOR_AUTOSAVE_MODES,
	type FileEditorAutosaveMode,
	normalizeFileEditorAutosaveMode,
} from "@/hooks/git/file-editor-workspace";
import type { SettingsSectionProps } from "./settings-section-props";

export function DiagnosticsSection(): React.ReactElement {
	return (
		<section aria-labelledby="settings-diagnostics-heading" className="space-y-2">
			<h3 id="settings-diagnostics-heading" className="m-0 kb-meta-text text-[13px] font-semibold">
				Diagnostics
			</h3>
			<p className="m-0 text-sm leading-6 text-text-secondary">
				Open the Diagnostics panel from Help → Diagnostics… or choose Diagnostics under More toolbar actions when
				enabled in Appearance. Change console verbosity from the Timeline tab without changing flight-recorder
				capture. These tools do not change settings in this form.
			</p>
		</section>
	);
}

const FILE_EDITOR_AUTOSAVE_LABELS: Record<FileEditorAutosaveMode, string> = {
	off: "Off",
	delay: "After a short delay",
	focus: "When focus leaves the editor",
};

export function EditorSection({ fields, setField, disabled }: SettingsSectionProps): React.ReactElement {
	return (
		<section
			aria-labelledby="settings-editor-heading"
			className="settings-section-break mt-6 space-y-4 border-t border-border pt-6"
		>
			<h3 id="settings-editor-heading" className="m-0 kb-meta-text text-[13px] font-semibold">
				Editor
			</h3>
			<SettingsSwitch
				checked={fields.showGeneratedWorktrees}
				onCheckedChange={(value) => setField("showGeneratedWorktrees", value)}
				disabled={disabled}
				label="Show generated worktrees"
				description="Show generated worktree folders in the Files tree for all projects."
			/>
			<div className="settings-control-row flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border py-3">
				<div className="min-w-0 flex-1 basis-40">
					<label
						htmlFor="runtime-settings-file-editor-autosave"
						className="block text-[13.5px] leading-5 text-text-primary"
					>
						File editor autosave
					</label>
					<p
						id="runtime-settings-file-editor-autosave-help"
						className="m-0 text-xs leading-[18px] text-text-secondary"
					>
						Controls saves made by the in-app Files editor. Manual save remains available in every mode.
					</p>
				</div>
				<select
					id="runtime-settings-file-editor-autosave"
					name="fileEditorAutosaveMode"
					aria-describedby="runtime-settings-file-editor-autosave-help"
					value={fields.fileEditorAutosaveMode}
					onChange={(event) => {
						setField("fileEditorAutosaveMode", normalizeFileEditorAutosaveMode(event.currentTarget.value));
					}}
					disabled={disabled}
					className="h-7 max-w-full rounded-md border border-border-bright bg-surface-2 px-2 text-[13px] text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus disabled:opacity-40"
				>
					{FILE_EDITOR_AUTOSAVE_MODES.map((mode) => (
						<option key={mode} value={mode}>
							{FILE_EDITOR_AUTOSAVE_LABELS[mode]}
						</option>
					))}
				</select>
			</div>
		</section>
	);
}

export function BranchesSection({ fields, setField, disabled }: SettingsSectionProps): React.ReactElement {
	return (
		<section aria-labelledby="settings-branches-heading" className="space-y-4">
			<h3 id="settings-branches-heading" className="m-0 kb-meta-text text-[13px] font-semibold">
				Branch pickers
			</h3>
			<SettingsSwitch
				checked={fields.groupBranchesByFolder}
				onCheckedChange={(value) => setField("groupBranchesByFolder", value)}
				disabled={disabled}
				label="Group branches by folder"
				description="Show slash-separated branch names in expandable folders. Search still matches full branch names."
			/>
		</section>
	);
}

export function TroubleshootingSection({ onResetLayout }: { onResetLayout: () => void }): React.ReactElement {
	return (
		<section aria-labelledby="settings-troubleshooting-heading" className="space-y-4">
			<h3 id="settings-troubleshooting-heading" className="m-0 kb-meta-text text-[13px] font-semibold">
				Layout recovery
			</h3>
			<div>
				<Button size="sm" onClick={onResetLayout}>
					Reset this window's layout now
				</Button>
				<p className="text-text-secondary text-sm leading-6 mt-2 mb-0">
					Immediately reset this window's sidebar, split pane, and terminal resize customizations to their
					defaults. Saved layout preferences are shared with other windows using this runtime. This does not change
					project settings or restart tasks. Cancel will not undo this action.
				</p>
			</div>
		</section>
	);
}
