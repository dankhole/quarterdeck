import type { WorkProfileTemplate, WorkStateResponse } from "@runtime-contract";
import { useCallback, useRef, useState } from "react";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import { Button } from "@/components/ui/button";
import { useWorkOperation } from "@/hooks/work-settings/use-work-operation";
import { workSettingsQueries } from "@/hooks/work-settings/work-settings-queries";
import type { AgentPickerContext } from "./agent-settings-fields";
import { CreateProfileDialog } from "./create-profile-dialog";
import { helpText, rowActions, SelectField, SettingsDisclosure, WorkError } from "./fields";
import { ProfileEditor } from "./profile-editor";
import { downloadWorkProfileTemplate, readWorkProfileTemplate } from "./profile-template-file";
import { TypedConfirmation } from "./typed-confirmation";

interface ProfileSettingsPanelProps {
	state: WorkStateResponse;
	setState: (state: WorkStateResponse) => void;
	initialProfileId?: string;
	projects: readonly SettingsProject[];
	agentContext: AgentPickerContext;
	disabled: boolean;
	onDirtyChange: (dirty: boolean) => void;
}

type DialogState =
	| { kind: "create"; template: WorkProfileTemplate | null }
	| { kind: "delete_profile"; id: string; name: string }
	| { kind: "delete_all" };

function defaultProfileId(state: WorkStateResponse): string | null {
	return state.profiles.find(({ id }) => id === state.activeProfileId)?.id ?? state.profiles[0]?.id ?? null;
}

export function ProfileSettingsPanel({
	state,
	setState,
	initialProfileId,
	projects,
	agentContext,
	disabled,
	onDirtyChange,
}: ProfileSettingsPanelProps) {
	// A notification can open a profile that isn't active. Pin the editor to the
	// requested ID even if the profile list changes or the profile read fails.
	const [profileId, setProfileId] = useState(() => initialProfileId ?? defaultProfileId(state));
	const [dialog, setDialog] = useState<DialogState | null>(null);
	const [dirty, setDirty] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const templateInput = useRef<HTMLInputElement>(null);
	const { run, busy } = useWorkOperation();
	const trackDirty = useCallback(
		(next: boolean) => {
			setDirty(next);
			onDirtyChange(next);
		},
		[onDirtyChange],
	);
	// An unscoped open can see an empty cached list while the current list loads.
	// Once a profile is selected, don't follow later changes to the active profile.
	const loadedDefaultId = profileId === null ? defaultProfileId(state) : null;
	if (loadedDefaultId !== null) setProfileId(loadedDefaultId);

	const profileInList = state.profiles.some(({ id }) => id === profileId);
	const profileChoices = state.profiles.map(({ id, name }) => ({ value: id, label: name }));
	if (!profileInList) {
		profileChoices.unshift({ value: profileId ?? "", label: profileId ? "Selected profile" : "Choose a profile" });
	}
	const showProfilePicker = state.profiles.length > 1 || (!profileInList && state.profiles.length > 0);
	const unavailable = disabled || busy;
	const closeDialog = () => setDialog(null);
	const create = async (name: string, template: WorkProfileTemplate | null) => {
		let created = false;
		await run(async () => {
			setError(null);
			setNotice(null);
			try {
				const { profile } = await workSettingsQueries.create(name, template);
				setProfileId(profile.id);
				closeDialog();
				created = true;
			} catch {
				// The create dialog provides the recovery message.
			}
		});
		return created;
	};
	const importTemplate = (file: File) =>
		void run(async () => {
			setError(null);
			setNotice(null);
			try {
				setDialog({ kind: "create", template: await readWorkProfileTemplate(file) });
			} catch {
				setError("Could not read this file. Choose a valid Quarterdeck Work profile template (16 MB or less).");
			}
		});
	const remove = async (confirmation: string) => {
		let removed = false;
		await run(async () => {
			setError(null);
			setNotice(null);
			try {
				if (dialog?.kind === "delete_all" && confirmation === "DELETE") {
					await workSettingsQueries.deleteAll();
					setState({ ...state, profiles: [], activeProfileId: null });
					setProfileId(null);
					setNotice("All Work data was deleted.");
				} else if (dialog?.kind === "delete_profile" && confirmation === dialog.name) {
					const next = await workSettingsQueries.deleteProfile(dialog.id, confirmation);
					setState(next);
					setProfileId(defaultProfileId(next));
					setNotice("Work profile deleted.");
				} else return;
				removed = true;
			} catch {
				// Keep the dialog and typed phrase so the user can retry.
			}
		});
		return removed;
	};

	return (
		<div className="min-w-0 space-y-4">
			<section aria-labelledby="work-profiles-heading" className="grid grid-cols-1 gap-3">
				<h3 id="work-profiles-heading" className="text-sm font-emphasis text-text-primary">
					Profiles
				</h3>
				{state.profiles.length === 0 ? (
					<p className={helpText}>Create or import a profile to connect your accounts and choose what to watch.</p>
				) : null}
				{showProfilePicker ? (
					<SelectField
						label="Profile to edit"
						disabled={unavailable || dirty}
						value={profileId ?? ""}
						choices={profileChoices}
						onChange={(id) => {
							setProfileId(id || null);
							setError(null);
							setNotice(null);
						}}
					/>
				) : null}
				<div className={`${rowActions} pointer-coarse:[&>button]:min-h-11`}>
					<Button
						size="dialog"
						variant={profileId ? "default" : "primary"}
						disabled={unavailable || dirty}
						onClick={() => setDialog({ kind: "create", template: null })}
					>
						New profile…
					</Button>
					<Button size="dialog" disabled={unavailable || dirty} onClick={() => templateInput.current?.click()}>
						Import template…
					</Button>
					<input
						ref={templateInput}
						type="file"
						accept=".json,application/json"
						className="hidden"
						aria-label="Work profile template file"
						onChange={(event) => {
							const file = event.target.files?.[0];
							event.target.value = "";
							if (file) importTemplate(file);
						}}
					/>
				</div>
				{error ? <WorkError>{error}</WorkError> : null}
				{notice ? (
					<p className={helpText} role="status">
						{notice}
					</p>
				) : null}
				{profileId ? (
					<ProfileEditor
						key={profileId}
						profileId={profileId}
						projects={projects}
						agentContext={agentContext}
						disabled={unavailable}
						active={profileId === state.activeProfileId}
						run={run}
						onDirtyChange={trackDirty}
						onSetActive={() =>
							run(async () => {
								setError(null);
								try {
									setState(await workSettingsQueries.setActive(profileId));
								} catch {
									setError("Could not set the active Work profile. Try again.");
								}
							})
						}
						onExport={() =>
							run(async () => {
								setError(null);
								try {
									downloadWorkProfileTemplate((await workSettingsQueries.exportTemplate(profileId)).template);
								} catch {
									setError("Could not export this profile template. Try again.");
								}
							})
						}
						onDelete={(profile) => setDialog({ kind: "delete_profile", id: profile.id, name: profile.name })}
					/>
				) : null}
			</section>
			<SettingsDisclosure title="Data">
				<p className={helpText}>
					Delete every Work profile, its work items and suggestions, action history, and saved tokens. Existing
					Quarterdeck tasks are not deleted.
				</p>
				<Button
					size="dialog"
					variant="ghost"
					disabled={unavailable || dirty || !state.profiles.length}
					onClick={() => setDialog({ kind: "delete_all" })}
				>
					Delete all Work data…
				</Button>
			</SettingsDisclosure>
			{dialog?.kind === "create" ? (
				<CreateProfileDialog template={dialog.template} busy={busy} onCreate={create} onClose={closeDialog} />
			) : null}
			{dialog?.kind === "delete_profile" ? (
				<TypedConfirmation
					title="Delete profile"
					description={`Permanently remove “${dialog.name}”, its settings, items, suggestions, action history, and saved tokens. Existing tasks remain.`}
					phrase={dialog.name}
					busy={busy}
					onClose={closeDialog}
					onConfirm={remove}
				/>
			) : null}
			{dialog?.kind === "delete_all" ? (
				<TypedConfirmation
					title="Delete all Work data"
					description="Permanently remove all profiles, settings, items, suggestions, action history, and saved tokens. Existing tasks remain."
					phrase="DELETE"
					busy={busy}
					onClose={closeDialog}
					onConfirm={remove}
				/>
			) : null}
		</div>
	);
}
