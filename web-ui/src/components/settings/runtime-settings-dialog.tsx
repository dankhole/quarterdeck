// Settings navigation and one draft/save session, pinned to its opening project.
import { areRuntimeProjectShortcutsEqual } from "@runtime-shortcuts";
import { ExternalLink, Settings } from "lucide-react";
import { type ReactElement, type ReactNode, useCallback, useId, useRef, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import {
	type IntegrationFormState,
	IntegrationSettingsSection,
} from "@/components/integrations/integration-settings-section";
import { HarnessSection } from "@/components/settings/agent-section";
import { AppearanceSection } from "@/components/settings/appearance-section";
import { CodeNavigationSection } from "@/components/settings/code-navigation-section";
import { DesktopEnvironmentSection } from "@/components/settings/desktop-environment-section";
import { AiFeaturesSection, NotificationsSection, TerminalSection } from "@/components/settings/display-sections";
import {
	BranchesSection,
	DiagnosticsSection,
	EditorSection,
	TroubleshootingSection,
} from "@/components/settings/general-sections";
import { PromptShortcutDefaultsSection } from "@/components/settings/prompt-shortcut-defaults-section";
import { RemoteCompanionSection } from "@/components/settings/remote-companion-section";
import {
	getSettingsCategory,
	getSettingsNavigationGroups,
	getSettingsProjectName,
	getSettingsScopeDescription,
	resolveSettingsProject,
	type SettingsCategoryId,
	type SettingsProject,
} from "@/components/settings/settings-navigation";
import { ShortcutsSection } from "@/components/settings/shortcuts-section";
import { TaskCreationSection } from "@/components/settings/task-creation-section";
import { WorkSettingsSection } from "@/components/settings/work-settings-section";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { useDesktopDraftProtection } from "@/hooks/app";
import { buildSettingsSaveRequest, getProjectShortcutSaveError } from "@/hooks/settings/settings-form";
import { useSettingsForm } from "@/hooks/settings/use-settings-form";
import { invalidateWorkSettings } from "@/hooks/work/work-state";
import { useLayoutCustomizations } from "@/resize/layout-customizations";
import { openFileOnHost } from "@/runtime/runtime-config-query";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { useRuntimeConfig } from "@/runtime/use-runtime-config";
import { formatPathForDisplay } from "@/utils/path-display";
import { toErrorMessage } from "@/utils/to-error-message";

export type RuntimeSettingsSection = "shortcuts" | "integrations" | "work";

interface RuntimeSettingsDialogProps {
	open: boolean;
	projectId: string | null;
	/** Live registry; the session resolves its locked project ID from this list. */
	projects: readonly SettingsProject[];
	initialConfig?: RuntimeConfigResponse | null;
	onOpenChange: (open: boolean) => void;
	onSaved?: () => void;
	onOpenDiagnostics?: (opener: HTMLButtonElement) => void;
	initialSection?: RuntimeSettingsSection | null;
	initialWorkProfileId?: string;
}

/** Closing ends the draft session; reopening mounts a fresh identity and selection. */
export function RuntimeSettingsDialog(props: RuntimeSettingsDialogProps): ReactElement | null {
	return props.open ? <SettingsDialogSession {...props} /> : null;
}

function SettingsDialogSession({
	projectId: incomingProjectId,
	projects,
	initialConfig: incomingConfig = null,
	onOpenChange,
	onSaved,
	onOpenDiagnostics,
	initialSection,
	initialWorkProfileId,
}: RuntimeSettingsDialogProps): ReactElement {
	// Never retarget an open form. useRuntimeConfig can retain data during a project
	// change, and edited project fields must not reconcile into another destination.
	const [target] = useState(() => ({
		projectId: incomingProjectId,
		initialConfig: incomingConfig,
		workProfileId: initialSection === "work" ? initialWorkProfileId : undefined,
	}));
	const projectId = target.projectId;
	const scopeChanged = incomingProjectId !== projectId;
	const project = resolveSettingsProject(projects, projectId);
	const projectName = getSettingsProjectName(project, projectId);
	const { config, isLoading, isSaving, save, refresh } = useRuntimeConfig(
		true,
		projectId,
		scopeChanged ? target.initialConfig : incomingConfig,
	);
	const { resetLayoutCustomizations } = useLayoutCustomizations();
	const [saveError, setSaveError] = useState<string | null>(null);
	const [selectedCategory, setSelectedCategory] = useState<SettingsCategoryId>(initialSection ?? "agents");
	const [visitedIntegrations, setVisitedIntegrations] = useState(initialSection === "integrations");
	const [integrationForm, setIntegrationForm] = useState<IntegrationFormState>({
		dirty: false,
		canSave: false,
		feedback: null,
	});
	const integrationsFormId = useId();
	const [visitedWork, setVisitedWork] = useState(initialSection === "work");
	const [workDraftDirty, setWorkDraftDirty] = useState(false);
	const [visitedPromptShortcuts, setVisitedPromptShortcuts] = useState(false);
	const pageRef = useRef<HTMLDivElement | null>(null);
	const openerRef = useRef<HTMLElement | null>(null);
	const groups = getSettingsNavigationGroups(projectName);
	const category = getSettingsCategory(selectedCategory);
	const isAppearance = selectedCategory === "appearance";
	const isIntegrations = selectedCategory === "integrations";
	const categoryDescription =
		category.description ??
		(category.scope === "project" && !projectId
			? "Select a project to edit its settings. All-project settings remain available."
			: isIntegrations
				? `Show pull request, CI and Jira status on task cards in ${projectName}. Nothing is posted to the hosts.`
				: getSettingsScopeDescription(category.scope, projectName));
	const usesMainSave =
		(category.scope === "global" && selectedCategory !== "prompt-shortcuts" && selectedCategory !== "work") ||
		(category.scope === "project" && selectedCategory !== "integrations" && Boolean(projectId));
	const destinationError = !projectId
		? null
		: !project
			? "This settings project is not registered. Save changes is disabled in this project-bound session. Cancel and reopen Settings for an available project. Your drafts have not been transferred or saved."
			: project.availability?.status === "unavailable"
				? "This project folder is unavailable. Save changes is disabled in this project-bound session. Locate the folder or check its availability outside Settings before saving. Your drafts are preserved."
				: null;
	const loadFailed = config === null && !isLoading;
	const blockingError =
		destinationError ??
		(loadFailed ? "Could not load runtime settings. Save changes is unavailable until these settings load." : null);
	const controlsDisabled = isLoading || isSaving || config === null || destinationError !== null;
	const canEditProject = Boolean(project && config?.projectConfigPath && destinationError === null);
	const { fields, setField, acceptSavedValues, hasUnsavedChanges, changedScopes } = useSettingsForm(config, true);
	const showRuntimeStatus = !isAppearance || hasUnsavedChanges;
	const hasSeparateDraft = integrationForm.dirty || workDraftDirty;
	const canFinishAppearance = isAppearance && !hasUnsavedChanges && !hasSeparateDraft && !isSaving;
	useDesktopDraftProtection("Settings", hasUnsavedChanges || hasSeparateDraft || isSaving);

	const selectCategory = (next: SettingsCategoryId) => {
		setSelectedCategory(next);
		if (next === "integrations") setVisitedIntegrations(true);
		if (next === "prompt-shortcuts") setVisitedPromptShortcuts(true);
		if (next === "work") setVisitedWork(true);
		if (pageRef.current) pageRef.current.scrollTop = 0;
	};

	const handleSave = async () => {
		setSaveError(null);
		if (!config || isSaving || destinationError) {
			setSaveError(blockingError ?? "Runtime settings are still loading. Try again in a moment.");
			return;
		}
		if (changedScopes.includes("project") && !canEditProject) {
			setSaveError("Project changes need an available project destination. Your changes have not been saved.");
			return;
		}
		const savedShortcuts = config.shortcuts ?? [];
		const shortcutsChanged = canEditProject && !areRuntimeProjectShortcutsEqual(fields.shortcuts, savedShortcuts);
		if (shortcutsChanged) {
			const shortcutError = getProjectShortcutSaveError(fields.shortcuts, savedShortcuts);
			if (shortcutError) {
				if (selectedCategory !== "shortcuts") selectCategory("shortcuts");
				setSaveError(shortcutError);
				return;
			}
		}
		const workChanged = fields.workEnabled !== (config.workEnabled ?? false);
		const payload = { ...buildSettingsSaveRequest(fields, canEditProject) };
		if (!workChanged) delete payload.workEnabled;
		if (!shortcutsChanged) delete payload.shortcuts;
		const saved = await save(payload);
		if (!saved) {
			setSaveError("Could not save runtime settings. Check runtime logs and try again.");
			return;
		}
		if (workChanged) invalidateWorkSettings();
		onSaved?.();
		if (hasSeparateDraft || isIntegrations) acceptSavedValues(saved);
		else onOpenChange(false);
	};

	const handleOpenFilePath = useCallback(
		(filePath: string) => {
			setSaveError(null);
			void openFileOnHost(projectId, filePath).then(
				(response) => {
					if (response.outcome === "simulated") {
						showAppToast({
							intent: "success",
							message: "Agent Lab recorded the file-open request; no desktop window was opened.",
						});
					}
				},
				(error) => setSaveError(`Could not open file on host: ${toErrorMessage(error)}`),
			);
		},
		[projectId],
	);

	const sectionProps = { fields, setField, disabled: controlsDisabled } as const;
	const projectSectionProps = { ...sectionProps, disabled: controlsDisabled || !canEditProject };
	const pages: Record<SettingsCategoryId, ReactNode> = {
		agents: <HarnessSection {...sectionProps} config={config} />,
		notifications: <NotificationsSection {...sectionProps} />,
		branches: <BranchesSection {...sectionProps} />,
		"terminal-editor": (
			<>
				<TerminalSection {...sectionProps} />
				<EditorSection {...sectionProps} />
			</>
		),
		"code-navigation": <CodeNavigationSection {...sectionProps} projectId={projectId} />,
		"prompt-shortcuts": visitedPromptShortcuts && (
			<PromptShortcutDefaultsSection
				disabled={isSaving}
				onSaved={() => {
					refresh();
					onSaved?.();
				}}
			/>
		),
		"task-creation": canEditProject ? (
			<TaskCreationSection {...projectSectionProps} projectName={projectName} folderOnly={project?.folderOnly} />
		) : (
			<ProjectSettingsEmptyState projectId={projectId} reason={destinationError} />
		),
		shortcuts: canEditProject ? (
			<ShortcutsSection {...projectSectionProps} />
		) : (
			<ProjectSettingsEmptyState projectId={projectId} reason={destinationError} />
		),
		appearance: <AppearanceSection />,
		integrations:
			projectId && (project || integrationForm.dirty) ? (
				visitedIntegrations && (
					<IntegrationSettingsSection
						key={projectId}
						projectId={projectId}
						disabled={isSaving || !!destinationError}
						footerFormId={integrationsFormId}
						onFormStateChange={setIntegrationForm}
					/>
				)
			) : (
				<ProjectSettingsEmptyState projectId={projectId} reason={destinationError} />
			),
		work: visitedWork && (
			<WorkSettingsSection
				{...sectionProps}
				initialProfileId={target.workProfileId}
				profileControlsDisabled={isSaving}
				projects={projects}
				agents={config?.agents ?? []}
				onDirtyChange={setWorkDraftDirty}
			/>
		),
		"runtime-environment": <DesktopEnvironmentSection open />,
		"remote-companion": selectedCategory === "remote-companion" && (
			<RemoteCompanionSection
				projectId={canEditProject && !scopeChanged ? projectId : null}
				projectName={projectName}
			/>
		),
		diagnostics: (
			<>
				<DiagnosticsSection onOpenDiagnostics={onOpenDiagnostics} disabled={isSaving} />
				<AiFeaturesSection llmConfigured={config?.llmConfigured ?? false} />
			</>
		),
		troubleshooting: <TroubleshootingSection onResetLayout={resetLayoutCustomizations} />,
	};
	const configPath =
		category.scope === "global"
			? config?.globalConfigPath
			: category.scope === "project" && selectedCategory !== "integrations"
				? config?.projectConfigPath
				: null;
	const changedScopeLabels = changedScopes.map((scope) =>
		scope === "global" ? "All projects" : `Project: ${projectName}`,
	);
	if (integrationForm.dirty) changedScopeLabels.push("Integrations");
	if (workDraftDirty) changedScopeLabels.push("Work profile");
	const integrationFeedback = isIntegrations ? integrationForm.feedback : null;

	return (
		<Dialog
			open
			onOpenChange={(next) => !isSaving && onOpenChange(next)}
			onOpenAutoFocus={() => {
				const active = document.activeElement;
				openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
			}}
			onCloseAutoFocus={(event) => {
				// Settings opens by shortcut or native command without a Radix trigger.
				// Do not steal focus if navigation or another overlay has already claimed it.
				const opener = openerRef.current;
				if (opener?.isConnected && document.activeElement === document.body) {
					event.preventDefault();
					opener.focus({ preventScroll: true });
				}
			}}
			contentClassName="overflow-hidden rounded-xl md:top-[72px] md:bottom-auto md:my-0"
			contentStyle={{ width: "calc(100vw - 48px)", maxWidth: 980, height: "min(700px, calc(100dvh - 96px))" }}
		>
			<DialogHeader title="Settings" icon={<Settings size={16} />} variant="divided" />
			{blockingError && showRuntimeStatus ? (
				<div className="shrink-0 border-b border-border px-4 py-2 text-sm leading-5">
					<p role="alert" className="m-0 text-readable-status-red">
						{blockingError}
					</p>
					{loadFailed && !destinationError ? (
						<Button size="sm" className="mt-2" onClick={refresh}>
							Retry loading settings
						</Button>
					) : null}
				</div>
			) : null}
			<DialogBody className="runtime-settings !p-0 !overflow-hidden flex flex-col md:flex-row">
				<div className="shrink-0 border-b border-border px-3 py-2 md:hidden">
					<label htmlFor="settings-category" className="sr-only">
						Settings category
					</label>
					<select
						id="settings-category"
						value={selectedCategory}
						onChange={(event) => selectCategory(event.target.value as SettingsCategoryId)}
						className="w-full min-w-0 rounded-md border border-border-bright bg-surface-2 px-2 py-1.5 text-sm text-text-primary focus:outline-2 focus:outline-border-focus"
					>
						{groups.map((group) => (
							<optgroup key={group.id} label={group.label}>
								{group.categories.map((item) => (
									<option key={item.id} value={item.id}>
										{item.title}
									</option>
								))}
							</optgroup>
						))}
					</select>
				</div>
				<nav
					aria-label="Settings categories"
					className="hidden w-[180px] shrink-0 overflow-y-auto border-r border-border bg-surface-0 px-2 py-2.5 md:block min-[1000px]:w-[220px]"
				>
					{groups.map((group) => (
						<div key={group.id}>
							<p
								id={`settings-group-${group.id}`}
								className="m-0 truncate px-2 pt-2.5 pb-1 text-[11.5px] font-semibold text-text-secondary"
								title={group.label}
							>
								{group.label}
							</p>
							<ul aria-labelledby={`settings-group-${group.id}`} className="m-0 list-none p-0">
								{group.categories.map((item) => (
									<li key={item.id}>
										<button
											type="button"
											aria-current={selectedCategory === item.id ? "page" : undefined}
											aria-controls={`settings-page-${item.id}`}
											onClick={() => selectCategory(item.id)}
											className={cn(
												"relative block w-full cursor-pointer rounded-md px-2 py-[5px] text-left text-[13px] leading-[19.5px] focus-visible:outline-2 focus-visible:outline-border-focus",
												"kb-meta-text hover:bg-surface-3 hover:text-text-primary!",
												selectedCategory === item.id && "kb-selection-marker",
											)}
										>
											{item.title}
										</button>
									</li>
								))}
							</ul>
						</div>
					))}
				</nav>
				<div
					ref={pageRef}
					className="settings-content min-h-0 min-w-0 flex-1 overflow-y-auto p-3 md:px-[22px] md:py-[18px]"
				>
					<header className="settings-page-header mb-3.5">
						<h2
							id="settings-category-heading"
							className="mb-0.5 text-base font-semibold leading-6 text-text-primary"
						>
							{category.title}
						</h2>
						<p className="m-0 text-[13px] leading-5 text-text-secondary">
							{categoryDescription}
							{usesMainSave ? " Use Save changes to apply edits." : null}
						</p>
						{category.scope === "project" && project?.path ? (
							<details className="mt-1.5 min-w-0 max-w-full text-xs leading-[18px] text-text-secondary">
								<summary
									className="w-fit cursor-pointer focus-visible:outline-2 focus-visible:outline-border-focus"
									title={project.path}
								>
									Project folder
								</summary>
								<p className="mt-1 mb-0 break-all font-mono">{formatPathForDisplay(project.path)}</p>
							</details>
						) : null}
					</header>
					{isLoading && showRuntimeStatus ? (
						<p role="status" className="text-sm text-text-secondary">
							Loading settings…
						</p>
					) : null}
					{scopeChanged && showRuntimeStatus ? (
						<p
							role="status"
							className="mb-4 rounded-md border border-status-orange/40 p-3 text-sm leading-6 text-text-primary"
						>
							Settings remain for {projectName}. Save or cancel these changes, then reopen Settings to edit the
							newly selected project.
						</p>
					) : null}
					{/* Keep sections mounted across category changes so nested editor drafts survive. */}
					{groups
						.flatMap((group) => group.categories)
						.map((item) => (
							<section
								key={item.id}
								id={`settings-page-${item.id}`}
								aria-label={item.title}
								hidden={selectedCategory !== item.id}
							>
								{pages[item.id]}
							</section>
						))}
				</div>
			</DialogBody>
			<div
				className={cn(
					"shrink-0 text-sm leading-5",
					(saveError || integrationFeedback || changedScopeLabels.length > 0) &&
						"border-t border-border px-4 py-2",
				)}
			>
				{saveError ? (
					<p role="alert" className="m-0 text-readable-status-red">
						{saveError}
					</p>
				) : null}
				{integrationFeedback && (
					<p
						role={integrationFeedback.error ? "alert" : "status"}
						className={cn("m-0", integrationFeedback.error ? "text-readable-status-red" : "text-text-secondary")}
					>
						{integrationFeedback.message}
					</p>
				)}
				<p id="settings-unsaved-changes" className="m-0 text-text-secondary" aria-live="polite" aria-atomic="true">
					{changedScopeLabels.length > 0
						? `Unsaved changes: ${changedScopeLabels.join("; ")} (all categories).`
						: ""}
				</p>
			</div>
			<p id="settings-form-save-description" className="sr-only">
				This saves edits in the main form, including Enable Work. It does not save integration or Work profile
				drafts.
			</p>
			<p id="settings-cancel-description" className="sr-only">
				Cancel discards unsaved edits but does not undo actions that already took effect.
			</p>
			<DialogFooter>
				<div className="mr-auto flex min-w-0 flex-wrap items-center gap-1">
					{configPath ? (
						<Button
							variant="ghost"
							size="dialog"
							onClick={() => handleOpenFilePath(configPath)}
							aria-label={`Open configuration file for ${category.scope === "global" ? "all projects" : projectName}`}
							title={configPath}
							icon={<ExternalLink size={12} />}
						>
							Open configuration file
						</Button>
					) : null}
					<Button
						size="dialog"
						variant="ghost"
						icon={<ExternalLink size={12} />}
						onClick={() =>
							window.open("https://github.com/dankhole/quarterdeck", "_blank", "noopener,noreferrer")
						}
					>
						Read the docs
					</Button>
				</div>
				{canFinishAppearance ? (
					<Button size="dialog" variant="primary" onClick={() => onOpenChange(false)}>
						Done
					</Button>
				) : (
					<div className="flex flex-wrap items-center justify-end gap-2">
						<Button
							size="dialog"
							onClick={() => onOpenChange(false)}
							disabled={isSaving}
							aria-describedby="settings-cancel-description"
						>
							Cancel
						</Button>
						{(!isIntegrations || hasUnsavedChanges) && (
							<Button
								size="dialog"
								variant={isIntegrations ? "default" : "primary"}
								onClick={() => void handleSave()}
								disabled={controlsDisabled || !hasUnsavedChanges}
								aria-describedby="settings-form-save-description"
							>
								{isIntegrations ? "Save other settings" : "Save changes"}
							</Button>
						)}
						{isIntegrations && (
							<Button
								type="submit"
								form={integrationsFormId}
								size="dialog"
								variant="primary"
								disabled={!integrationForm.canSave || !!destinationError || isSaving}
							>
								Save integrations
							</Button>
						)}
					</div>
				)}
			</DialogFooter>
		</Dialog>
	);
}

function ProjectSettingsEmptyState({
	projectId,
	reason,
}: {
	projectId: string | null;
	reason: string | null;
}): ReactElement {
	return (
		<p className="text-sm leading-6 text-text-secondary">
			{!projectId
				? "No project selected. Select a project, then reopen Settings to edit its task creation and command shortcuts."
				: (reason ??
					"Project settings are loading or unavailable. No project changes can be saved until a destination is ready.")}
		</p>
	);
}
