import { useEffect } from "react";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import type { SettingsSectionProps } from "@/components/settings/settings-section-props";
import { Button } from "@/components/ui/button";
import { SettingsSwitch } from "@/components/ui/settings-controls";
import { ProfileSettingsPanel } from "@/components/work-settings/profile-settings-panel";
import { useWorkRuntimeState } from "@/hooks/work/work-state";
import type { TaskAgentDisplayOption } from "@/utils/task-agent-display";

export function WorkSettingsSection({
	fields,
	setField,
	disabled,
	profileControlsDisabled = disabled,
	initialProfileId,
	projects,
	agents,
	onDirtyChange,
}: SettingsSectionProps & {
	initialProfileId?: string;
	profileControlsDisabled?: boolean;
	projects: readonly SettingsProject[];
	agents: readonly TaskAgentDisplayOption[];
	onDirtyChange: (dirty: boolean) => void;
}) {
	const work = useWorkRuntimeState(true);
	useEffect(() => {
		if (work.capability === "unsupported") onDirtyChange(false);
	}, [work.capability, onDirtyChange]);
	if (work.capability === "unsupported")
		return <p className="text-sm text-text-secondary">Work is not available in this runtime.</p>;
	if (!work.data)
		return work.error ? (
			<div className="space-y-2">
				<p role="alert" className="text-sm text-readable-status-orange">
					Could not check Work support.
				</p>
				<Button
					size="sm"
					onClick={() => {
						void work.refetch();
					}}
				>
					Retry loading Work
				</Button>
			</div>
		) : (
			<p role="status" className="text-sm text-text-secondary">
				Checking Work support…
			</p>
		);
	return (
		<div className="min-w-0 space-y-4">
			<SettingsSwitch
				className="pt-0"
				checked={fields.workEnabled}
				onCheckedChange={(checked) => setField("workEnabled", checked)}
				disabled={disabled}
				label="Enable Work"
				description="Use Save changes to apply. Turning Work off stops background checks and AI runs, but keeps your profiles and items."
			/>
			<ProfileSettingsPanel
				state={work.data}
				setState={work.setData}
				initialProfileId={initialProfileId}
				projects={projects}
				agentContext={{
					agents,
					projectId: projects.find((project) => project.availability?.status !== "unavailable")?.id ?? null,
				}}
				disabled={profileControlsDisabled}
				onDirtyChange={onDirtyChange}
			/>
		</div>
	);
}
