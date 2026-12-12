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
	projects: readonly SettingsProject[];
	agentContext: AgentPickerContext;
	disabled: boolean;
	onDirtyChange: (dirty: boolean) => void;
}

type DialogState =
	| { kind: "create"; template: WorkProfileTemplate | null }
	| { kind: "delete_profile"; id: string; name: string }
	| { kind: "delete_all" };

export function ProfileSettingsPanel({
	state,
	setState,
	projects,
	agentContext,
	disabled,
	onDirtyChange,
}: ProfileSettingsPanelProps) {
	const [editingId, setEditingId] = useState<string | null>(null);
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
	const current =
		state.profiles.find((profile) => profile.id === editingId) ??
		state.profiles.find((profile) => profile.id === state.activeProfileId) ??
		state.profiles[0];
	const profileId = current?.id ?? null;
	const unavailable = disabled || busy;
	const closeDialog = () => setDialog(null);
	const create = async (name: string, template: WorkProfileTemplate | null) => {
		let created = false;
		await run(async () => {
			setError(null);
			setNotice(null);
			try {
				const { profile } = await workSettingsQueries.create(name, template);
				setEditingId(profile.id);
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
					setNotice("All Work data was deleted.");
				} else if (dialog?.kind === "delete_profile" && confirmation === dialog.name) {
					setState(await workSettingsQueries.deleteProfile(dialog.id, confirmation));
					setNotice("Work profile deleted.");
				} else return;
				setEditingId(null);
				removed = true;
			} catch {
				// Keep the dialog and typed phrase so the user can retry.
			}
		});
		return removed;
	};

	return (
		<div className="min-w-0 space-y-4">
			<section aria-labelledby="work-profiles-heading" className="space-y-3">
				<h3 id="work-profiles-heading" className="m-0 text-sm font-semibold text-text-primary">
					Profiles
				</h3>
				{!profileId ? (
					<p className={helpText}>Create or import a profile to connect your accounts and choose what to watch.</p>
				) : null}
				{profileId && state.profiles.length > 1 ? (
					<SelectField
						label="Profile to edit"
						disabled={unavailable || dirty}
						value={profileId}
						choices={state.profiles.map(({ id, name }) => ({ value: id, label: name }))}
						onChange={(id) => {
							setEditingId(id);
							setError(null);
							setNotice(null);
						}}
					/>
				) : null}
				<div className={rowActions}>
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
					description="Permanently remove this profile, its settings, items, suggestions, action history, and saved tokens. Existing tasks remain."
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
