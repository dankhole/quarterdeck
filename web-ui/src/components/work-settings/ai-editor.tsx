import type { WorkAiSettings, WorkFeatureSettings, WorkSuggestionFeature } from "@runtime-contract";
import { useState } from "react";
import { type AgentPickerContext, AgentSettingsFields } from "./agent-settings-fields";
import { CheckField, helpText, SelectField, SettingsDisclosure, TextArea, WorkGroup } from "./fields";

const featureLabels = {
	triage: "Triage",
	summary: "Item summary",
	reply_draft: "Reply drafts",
	pr_review: "First-pass pull request review",
	suggested_task: "Suggested tasks",
	waiting_detection: "Detect requests waiting on others",
	follow_up: "Ask a follow-up",
	daily_summary: "Daily summary",
	meeting_prep: "Meeting preparation",
} satisfies Record<WorkSuggestionFeature, string>;
const modes = [
	{ value: "off", label: "Off" },
	{ value: "on_click", label: "When I click" },
	{ value: "automatic", label: "Prepare automatically" },
] as const;
const reviewModes = [
	{ value: "diff_only", label: "Diff only" },
	{ value: "review_worktree", label: "Temporary review worktree" },
] as const;

function FeatureEditor({
	feature,
	value,
	defaultAgent,
	agentContext,
	onChange,
}: {
	feature: WorkSuggestionFeature;
	value: WorkFeatureSettings;
	defaultAgent: WorkAiSettings["defaultAgent"];
	agentContext: AgentPickerContext;
	onChange: (value: WorkFeatureSettings) => void;
}) {
	const [open, setOpen] = useState(false);
	return (
		<SettingsDisclosure title={featureLabels[feature]} onOpenChange={setOpen}>
			<SelectField
				label="Run suggestions"
				choices={modes}
				value={value.mode}
				onChange={(mode) => onChange({ ...value, mode })}
			/>
			<CheckField
				label="Choose a different agent for this feature"
				checked={!!value.agent}
				onChange={(override) => onChange({ ...value, agent: override ? { ...defaultAgent } : null })}
			/>
			{open && value.agent ? (
				<AgentSettingsFields
					context={agentContext}
					value={value.agent}
					onChange={(agent) => onChange({ ...value, agent })}
				/>
			) : null}
			<TextArea
				label="Extra prompt instructions"
				value={value.promptNotes ?? ""}
				maxLength={20000}
				onChange={(notes) => onChange({ ...value, promptNotes: notes || null })}
			/>
			<p className={helpText}>
				This feature sends relevant item content to the selected model provider when it runs.
			</p>
		</SettingsDisclosure>
	);
}

export function AiEditor({
	value,
	agentContext,
	onChange,
}: {
	value: WorkAiSettings;
	agentContext: AgentPickerContext;
	onChange: (value: WorkAiSettings) => void;
}) {
	return (
		<div className="space-y-3">
			<p className={helpText}>
				AI suggestions are read-only. Runs send relevant item content to the selected model provider, never your
				saved Work tokens.
			</p>
			<WorkGroup title="Default agent">
				<AgentSettingsFields
					context={agentContext}
					value={value.defaultAgent}
					onChange={(defaultAgent) => onChange({ ...value, defaultAgent })}
				/>
			</WorkGroup>
			<CheckField
				label="Let AI triage change item states"
				checked={value.applyTriageAutomatically}
				onChange={(applyTriageAutomatically) => onChange({ ...value, applyTriageAutomatically })}
			/>
			<SelectField
				label="Pull request review context"
				choices={reviewModes}
				value={value.prReviewMode}
				onChange={(prReviewMode) => onChange({ ...value, prReviewMode })}
			/>
			{value.prReviewMode === "review_worktree" && (
				<p className={helpText}>
					Review worktrees require a routed Quarterdeck project. Work does not install dependencies or run code
					from the pull request.
				</p>
			)}
			<CheckField
				label="Review new commits automatically"
				checked={value.rerunReviewOnNewCommit}
				onChange={(rerunReviewOnNewCommit) => onChange({ ...value, rerunReviewOnNewCommit })}
			/>
			{(Object.keys(featureLabels) as WorkSuggestionFeature[]).map((feature) => (
				<FeatureEditor
					key={feature}
					feature={feature}
					value={value.features[feature]}
					defaultAgent={value.defaultAgent}
					agentContext={agentContext}
					onChange={(settings) => onChange({ ...value, features: { ...value.features, [feature]: settings } })}
				/>
			))}
		</div>
	);
}
