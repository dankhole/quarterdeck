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
						{waitingForSave ? "Save settings before changing the token." : credentialLabels[state]}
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

export function IntegrationSettingsSection({
	projectId,
	disabled,
	onDirtyChange,
}: {
	projectId: string;
	disabled: boolean;
	onDirtyChange?: (dirty: boolean) => void;
}) {
	const id = useId();
	const api = useProjectIntegrationSettings(projectId, true);
	const [draft, setDraft] = useState<RuntimeProjectIntegrationSettings | null>(null);
	const [formError, setFormError] = useState<string | null>(null);
	const [urlErrors, setUrlErrors] = useState<{ repoHost?: string | null; jira?: string | null }>({});
	const [announcement, setAnnouncement] = useState<string | null>(null);
	const saved = api.data?.settings;
	const current = draft ?? saved;
	const repoChanged = JSON.stringify(current?.repoHost) !== JSON.stringify(saved?.repoHost);
	const jiraChanged = JSON.stringify(current?.jira) !== JSON.stringify(saved?.jira);
	const dirty = repoChanged || jiraChanged;
	useLayoutEffect(() => {
		onDirtyChange?.(dirty);
	}, [dirty, onDirtyChange]);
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
	const errorTarget = api.mutationError?.target;
	const errorShownByToken =
		errorTarget === "repo_host" ? repoHost && !repoChanged : errorTarget === "jira" && jira && !jiraChanged;
	const settingsError = errorShownByToken ? null : api.mutationError?.message;
	const inactive = disabled || api.isLoading || api.busy;
	const update = (patch: Partial<RuntimeProjectIntegrationSettings>) => {
		setFormError(null);
		setAnnouncement(null);
		setUrlErrors((errors) => ({
			...errors,
			...("repoHost" in patch ? { repoHost: null } : {}),
			...("jira" in patch ? { jira: null } : {}),
		}));
		setDraft({ ...(current ?? saved), ...patch });
	};
	const submit = async () => {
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
		const errors = {
			repoHost: normalized.repoHost ? baseUrlError(normalized.repoHost.baseUrl) : null,
			jira: normalized.jira ? baseUrlError(normalized.jira.baseUrl) : null,
		};
		setUrlErrors(errors);
		if (errors.repoHost || errors.jira) return;
		if (normalized.jira?.authMode === "basic" && !normalized.jira.username) {
			setFormError("Enter the Jira account email or username for basic authentication.");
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
			className="flex min-w-0 flex-col gap-3.5"
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				void submit();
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
								aria-invalid={!!urlErrors.repoHost}
								aria-describedby={urlErrors.repoHost ? `${id}-repo-url-error` : undefined}
								className={DIALOG_INPUT_CLASS}
								onChange={(event) => update({ repoHost: { ...repoHost, baseUrl: event.target.value } })}
							/>
							{urlErrors.repoHost && (
								<p id={`${id}-repo-url-error`} role="alert" className="m-0 text-xs text-readable-status-red">
									{urlErrors.repoHost}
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
									aria-invalid={!!urlErrors.jira}
									aria-describedby={urlErrors.jira ? `${id}-jira-url-error` : undefined}
									className={DIALOG_INPUT_CLASS}
									onChange={(event) => update({ jira: { ...jira, baseUrl: event.target.value } })}
								/>
								{urlErrors.jira && (
									<p id={`${id}-jira-url-error`} role="alert" className="m-0 text-xs text-readable-status-red">
										{urlErrors.jira}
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
										className={DIALOG_INPUT_CLASS}
										onChange={(event) => update({ jira: { ...jira, username: event.target.value } })}
									/>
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
			<div className="space-y-2 border-t border-border pt-3">
				{(formError || settingsError) && (
					<p role="alert" className="m-0 text-sm text-readable-status-red">
						{formError ?? settingsError}
					</p>
				)}
				{announcement && (
					<p role="status" className="m-0 text-sm text-text-secondary">
						{announcement}
					</p>
				)}
				<Button type="submit" size="dialog" variant="primary" disabled={inactive || !dirty}>
					Save integrations
				</Button>
			</div>
		</form>
	);
}
