import {
	type RuntimeIntegrationCredentialState,
	type RuntimeIntegrationTarget,
	type RuntimeIntegrationTestConnectionResponse,
	type RuntimeJiraAuthMode,
	type RuntimeProjectIntegrationSettings,
	type RuntimeRepoHostKind,
	runtimeIntegrationCredentialSetRequestSchema,
	runtimeProjectIntegrationSettingsSchema,
} from "@runtime-contract";
import { Check, ChevronDown } from "lucide-react";
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
	DIALOG_FIELD_LABEL_CLASS,
	DIALOG_INPUT_CLASS,
	DIALOG_SELECT_TRIGGER_CLASS,
} from "@/components/ui/dialog-form-styles";
import {
	type UseProjectIntegrationSettingsResult,
	useProjectIntegrationSettings,
} from "@/hooks/integrations/use-project-integration-settings";
import { integrationOutcomeLabels } from "@/utils/integration-status-presentation";

const HOST_SELECT = cn(DIALOG_SELECT_TRIGGER_CLASS, "kb-meta-text appearance-none truncate pr-7");
const HOST_FIELDS = "grid grid-cols-1 gap-2.5 min-[1000px]:grid-cols-2";
const HOST_FIELDSET = "m-0 min-w-0 border-0 p-0 pt-2";
const HOST_LEGEND = "p-0 text-[13.5px] font-semibold text-text-primary";
const credentialLabels = {
	saved: "Saved",
	missing: "Missing",
	cli_fallback: "Using gh login",
	unavailable: "Credential store unavailable",
} satisfies Record<RuntimeIntegrationCredentialState, string>;

function Field({
	label,
	htmlFor,
	children,
	select,
}: {
	label: string;
	htmlFor: string;
	children: ReactNode;
	select?: boolean;
}) {
	return (
		<div className="min-w-0 space-y-[5px]">
			<label htmlFor={htmlFor} className={DIALOG_FIELD_LABEL_CLASS}>
				{label}
			</label>
			<div className="relative">
				{children}
				{select ? (
					<ChevronDown
						aria-hidden
						size={12}
						className="pointer-events-none absolute top-2.5 right-2.5 text-text-secondary"
					/>
				) : null}
			</div>
		</div>
	);
}

function Credentials({
	target,
	expectedBaseUrl,
	state,
	storeAvailable,
	waitingForSave,
	disabled,
	api,
}: {
	target: RuntimeIntegrationTarget;
	expectedBaseUrl: string | undefined;
	state: RuntimeIntegrationCredentialState;
	storeAvailable: boolean;
	waitingForSave: boolean;
	disabled: boolean;
	api: UseProjectIntegrationSettingsResult;
}) {
	const id = useId();
	const tokenInput = useRef<HTMLInputElement | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [test, setTest] = useState<RuntimeIntegrationTestConnectionResponse | null>(null);
	const [testing, setTesting] = useState(false);
	const credentialActionsDisabled =
		disabled || waitingForSave || !expectedBaseUrl || !storeAvailable || state === "unavailable";
	const operationError = !waitingForSave && api.mutationError?.target === target ? api.mutationError.message : null;
	const connectionResult =
		test?.outcome === "ok" && test.account
			? `Connected as ${test.account}`
			: test && (test.message ?? integrationOutcomeLabels[test.outcome]);

	const save = async () => {
		const input = tokenInput.current;
		if (!input || credentialActionsDisabled || !expectedBaseUrl) return;
		const token = input.value;
		input.value = "";
		const parsed = runtimeIntegrationCredentialSetRequestSchema.safeParse({ target, token, expectedBaseUrl });
		if (!parsed.success || /["'\\]/.test(token)) {
			setError("Enter a token without spaces, quotes, or backslashes.");
			return;
		}
		setError(null);
		setTest(null);
		await api.setCredential(target, token, expectedBaseUrl);
	};
	const remove = async () => {
		if (credentialActionsDisabled || !expectedBaseUrl) return;
		setError(null);
		setTest(null);
		await api.clearCredential(target, expectedBaseUrl);
	};
	const testConnection = async () => {
		setError(null);
		setTest(null);
		setTesting(true);
		try {
			setTest(await api.testConnection(target));
		} finally {
			setTesting(false);
		}
	};

	const connected = !waitingForSave && test?.outcome === "ok";
	return (
		<div className="mt-3 space-y-1.5 border-t border-border pt-2.5">
			<div className="flex flex-wrap items-baseline gap-x-2.5 text-[13px]">
				<label htmlFor={id} className="font-medium text-text-primary">
					{target === "jira" ? "Jira token" : "Repository token"}
				</label>
				<span
					id={`${id}-state`}
					role="status"
					className={cn(
						"inline-flex min-w-0 items-center gap-1 wrap-anywhere font-mono text-xs",
						connected ? "text-status-green" : "text-text-secondary",
					)}
				>
					{connected ? <Check aria-hidden size={12} className="shrink-0" /> : null}
					<span>
						{waitingForSave ? "Save integrations before changing the token." : credentialLabels[state]}
						{connectionResult && !waitingForSave ? ` · ${connectionResult}` : null}
					</span>
				</span>
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<input
					id={id}
					ref={tokenInput}
					type="password"
					autoComplete="new-password"
					spellCheck={false}
					maxLength={4096}
					disabled={credentialActionsDisabled}
					aria-describedby={`${id}-state ${id}-storage`}
					className={cn(DIALOG_INPUT_CLASS, "max-w-[240px] flex-1 basis-36")}
				/>
				<Button size="dialog" disabled={credentialActionsDisabled} onClick={() => void save()}>
					Save token
				</Button>
				{state === "saved" && (
					<Button size="dialog" variant="ghost" disabled={credentialActionsDisabled} onClick={() => void remove()}>
						Remove token
					</Button>
				)}
				<Button
					size="dialog"
					className="ml-auto h-[26px] px-2 text-[12.5px]"
					disabled={disabled || waitingForSave || testing}
					onClick={() => void testConnection()}
				>
					{testing ? "Testing connection…" : "Test connection"}
				</Button>
			</div>
			<p id={`${id}-storage`} className="m-0 text-xs leading-[18px] text-text-secondary">
				Stored in your system keychain. Other programs running as you can read it; use a read-only token.
			</p>
			{(error || operationError) && (
				<p role="alert" className="m-0 text-sm text-readable-status-red">
					{error ?? operationError}
				</p>
			)}
		</div>
	);
}

function baseUrlError(value: string): string | null {
	const invalidUrl = "Enter a valid base URL without credentials, a query, or a fragment.";
	try {
		const url = new URL(value);
		if (url.username || url.password || url.search || url.hash) return invalidUrl;
		const loopback =
			url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.[0-9]{1,3}){3}$/.test(url.hostname);
		return url.protocol === "https:" || (url.protocol === "http:" && loopback)
			? null
			: "Use HTTPS. HTTP is allowed only for localhost or a loopback IP address.";
	} catch {
		return invalidUrl;
	}
}

export interface IntegrationFormState {
	dirty: boolean;
	canSave: boolean;
	feedback: { error: boolean; message: string } | null;
}

type FieldErrors = Partial<Record<"repo-url" | "jira-url" | "jira-username", string | null>>;

export function IntegrationSettingsSection({
	projectId,
	disabled,
	footerFormId,
	onFormStateChange,
}: {
	projectId: string;
	disabled: boolean;
	footerFormId?: string;
	onFormStateChange?: (state: IntegrationFormState) => void;
}) {
	const id = useId();
	const api = useProjectIntegrationSettings(projectId, true);
	const [draft, setDraft] = useState<RuntimeProjectIntegrationSettings | null>(null);
	const [formError, setFormError] = useState<string | null>(null);
	const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
	const invalidInputRef = useRef<HTMLElement | null>(null);
	const [announcement, setAnnouncement] = useState<string | null>(null);
	const saved = api.data?.settings;
	const current = draft ?? saved;
	const repoChanged = JSON.stringify(current?.repoHost) !== JSON.stringify(saved?.repoHost);
	const jiraChanged = JSON.stringify(current?.jira) !== JSON.stringify(saved?.jira);
	const dirty = repoChanged || jiraChanged;
	const inactive = disabled || api.isLoading || api.busy;
	const canSave = !!saved && dirty && !inactive;
	const errorTarget = api.mutationError?.target;
	const errorShownByToken =
		errorTarget === "repo_host"
			? current?.repoHost && !repoChanged
			: errorTarget === "jira" && current?.jira && !jiraChanged;
	const feedbackError = formError ?? (errorShownByToken ? null : api.mutationError?.message);
	useLayoutEffect(() => {
		onFormStateChange?.({
			dirty,
			canSave,
			feedback: feedbackError
				? { error: true, message: feedbackError }
				: announcement
					? { error: false, message: announcement }
					: null,
		});
	}, [dirty, canSave, feedbackError, announcement, onFormStateChange]);
	useLayoutEffect(() => {
		invalidInputRef.current?.focus();
		invalidInputRef.current = null;
	}, [fieldErrors]);
	if (!saved || !api.data) {
		return api.loadFailed ? (
			<div className="space-y-2">
				<p role="alert" className="m-0 text-sm text-readable-status-red">
					Could not load integration settings.
				</p>
				<Button onClick={api.reload}>Retry loading integrations</Button>
			</div>
		) : (
			<p role="status" className="m-0 text-sm text-text-secondary">
				Loading integrations…
			</p>
		);
	}
	const { repoHost, jira } = current ?? saved;
	const update = (patch: Partial<RuntimeProjectIntegrationSettings>) => {
		setFormError(null);
		setAnnouncement(null);
		setFieldErrors((errors) => ({
			...errors,
			...("repoHost" in patch ? { "repo-url": null } : {}),
			...("jira" in patch ? { "jira-url": null, "jira-username": null } : {}),
		}));
		setDraft({ ...(current ?? saved), ...patch });
	};
	const submit = async (form: HTMLFormElement) => {
		if (!dirty || inactive) return;
		setFormError(null);
		setAnnouncement(null);
		const normalized: RuntimeProjectIntegrationSettings = {
			repoHost: repoHost ? { ...repoHost, baseUrl: repoHost.baseUrl.trim() } : null,
			jira: jira
				? {
						...jira,
						baseUrl: jira.baseUrl.trim(),
						username: jira.authMode === "basic" ? jira.username?.trim() || null : null,
					}
				: null,
		};
		const errors: FieldErrors = {
			"repo-url": normalized.repoHost ? baseUrlError(normalized.repoHost.baseUrl) : null,
			"jira-url": normalized.jira ? baseUrlError(normalized.jira.baseUrl) : null,
			"jira-username":
				normalized.jira?.authMode === "basic" && !normalized.jira.username
					? "Enter the Jira account email or username for basic authentication."
					: null,
		};
		setFieldErrors(errors);
		const firstInvalid = Object.entries(errors).find(([, error]) => error)?.[0];
		if (firstInvalid) {
			const input = form.elements.namedItem(`${id}-${firstInvalid}`);
			invalidInputRef.current = input instanceof HTMLElement ? input : null;
			setFormError("Check the highlighted integration fields.");
			return;
		}
		const result = runtimeProjectIntegrationSettingsSchema.safeParse(normalized);
		if (!result.success) {
			setFormError("Check the host settings and try again.");
			return;
		}
		if (await api.saveSettings(result.data)) {
			setDraft(null);
			setAnnouncement("Integration settings saved.");
		}
	};

	return (
		<form
			id={footerFormId}
			className="flex min-w-0 flex-col gap-3.5"
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				void submit(event.currentTarget);
			}}
		>
			<fieldset disabled={inactive} className={HOST_FIELDSET}>
				<legend className={HOST_LEGEND}>Pull requests and checks</legend>
				<div className={HOST_FIELDS}>
					<Field label="Repository host" htmlFor={`${id}-repo-host`} select>
						<select
							id={`${id}-repo-host`}
							value={repoHost?.kind ?? "none"}
							className={HOST_SELECT}
							onChange={(event) => {
								const kind = event.target.value as RuntimeRepoHostKind | "none";
								update({
									repoHost:
										kind === "none"
											? null
											: {
													kind,
													baseUrl:
														repoHost?.kind === kind
															? repoHost.baseUrl
															: kind === "github"
																? "https://github.com"
																: "",
												},
								});
							}}
						>
							<option value="none">Not configured</option>
							<option value="github">GitHub or GitHub Enterprise</option>
							<option value="bitbucket_server">Bitbucket Server or Data Center</option>
						</select>
					</Field>
					{repoHost && (
						<Field label="Repository base URL" htmlFor={`${id}-repo-url`}>
							<input
								id={`${id}-repo-url`}
								type="url"
								required
								maxLength={512}
								value={repoHost.baseUrl}
								aria-invalid={!!fieldErrors["repo-url"]}
								aria-describedby={fieldErrors["repo-url"] ? `${id}-repo-url-error` : undefined}
								className={DIALOG_INPUT_CLASS}
								onChange={(event) => update({ repoHost: { ...repoHost, baseUrl: event.target.value } })}
							/>
							{fieldErrors["repo-url"] && (
								<p id={`${id}-repo-url-error`} className="m-0 text-xs text-readable-status-red">
									{fieldErrors["repo-url"]}
								</p>
							)}
						</Field>
					)}
				</div>
				{repoHost && (
					<Credentials
						key={`repo:${saved.repoHost?.baseUrl}:${saved.repoHost?.kind}`}
						target="repo_host"
						expectedBaseUrl={saved.repoHost?.baseUrl}
						state={api.data.credentials.repoHost}
						storeAvailable={api.data.credentialStoreAvailable}
						waitingForSave={repoChanged}
						disabled={inactive}
						api={api}
					/>
				)}
			</fieldset>
			<hr className="m-0 border-0 border-t border-border" />
			<fieldset disabled={inactive} className={HOST_FIELDSET}>
				<legend className={HOST_LEGEND}>Jira issues</legend>
				<div className={HOST_FIELDS}>
					<Field label="Jira authentication" htmlFor={`${id}-jira-auth`} select>
						<select
							id={`${id}-jira-auth`}
							value={jira?.authMode ?? "none"}
							className={HOST_SELECT}
							onChange={(event) => {
								const authMode = event.target.value as RuntimeJiraAuthMode | "none";
								update({
									jira:
										authMode === "none"
											? null
											: { authMode, baseUrl: jira?.baseUrl ?? "", username: jira?.username ?? null },
								});
							}}
						>
							<option value="none">Not configured</option>
							<option value="bearer">Jira Server/Data Center (personal access token)</option>
							<option value="basic">Jira Cloud (email + API token)</option>
						</select>
					</Field>
					{jira && (
						<>
							<Field label="Jira base URL" htmlFor={`${id}-jira-url`}>
								<input
									id={`${id}-jira-url`}
									type="url"
									required
									maxLength={512}
									value={jira.baseUrl}
									aria-invalid={!!fieldErrors["jira-url"]}
									aria-describedby={fieldErrors["jira-url"] ? `${id}-jira-url-error` : undefined}
									className={DIALOG_INPUT_CLASS}
									onChange={(event) => update({ jira: { ...jira, baseUrl: event.target.value } })}
								/>
								{fieldErrors["jira-url"] && (
									<p id={`${id}-jira-url-error`} className="m-0 text-xs text-readable-status-red">
										{fieldErrors["jira-url"]}
									</p>
								)}
							</Field>
							{jira.authMode === "basic" && (
								<Field label="Jira username or email" htmlFor={`${id}-jira-username`}>
									<input
										id={`${id}-jira-username`}
										type="text"
										required
										maxLength={320}
										value={jira.username ?? ""}
										aria-invalid={!!fieldErrors["jira-username"]}
										aria-describedby={fieldErrors["jira-username"] ? `${id}-jira-username-error` : undefined}
										className={DIALOG_INPUT_CLASS}
										onChange={(event) => update({ jira: { ...jira, username: event.target.value } })}
									/>
									{fieldErrors["jira-username"] && (
										<p id={`${id}-jira-username-error`} className="m-0 text-xs text-readable-status-red">
											{fieldErrors["jira-username"]}
										</p>
									)}
								</Field>
							)}
						</>
					)}
				</div>
				{jira && (
					<Credentials
						key={`jira:${saved.jira?.baseUrl}:${saved.jira?.authMode}:${saved.jira?.username}`}
						target="jira"
						expectedBaseUrl={saved.jira?.baseUrl}
						state={api.data.credentials.jira}
						storeAvailable={api.data.credentialStoreAvailable}
						waitingForSave={jiraChanged}
						disabled={inactive}
						api={api}
					/>
				)}
			</fieldset>
			{!footerFormId && (
				<div className="space-y-2 border-t border-border pt-3">
					{feedbackError ? (
						<p role="alert" className="m-0 text-sm text-readable-status-red">
							{feedbackError}
						</p>
					) : (
						announcement && (
							<p role="status" className="m-0 text-sm text-text-secondary">
								{announcement}
							</p>
						)
					)}
					<Button type="submit" size="dialog" variant="primary" disabled={!canSave}>
						Save integrations
					</Button>
				</div>
			)}
		</form>
	);
}
