import type { WorkGitHostConnection, WorkWatch } from "@runtime-contract";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	type ReviewPolicyImportPreview,
	readReviewPolicyImport,
	setReviewPolicyImportSubstring,
} from "@/hooks/work-settings/review-policy-import";
import { helpText, rowActions, SettingsDisclosure, WorkError } from "./fields";
import { ReviewPolicyImportDetails } from "./review-policy-import-preview";

type PullRequests = WorkWatch["pullRequests"];

interface Props {
	host: WorkGitHostConnection;
	value: PullRequests;
	onChange: (value: PullRequests) => void;
	onShowProfileSave: () => void;
}

interface PreviewBasis {
	hostId: string;
	provider: WorkGitHostConnection["provider"];
	baseUrl: string;
	username: string;
	value: PullRequests;
}

type ImportState =
	| { kind: "idle" }
	| { kind: "applied"; value: PullRequests }
	| { kind: "loading"; basis: PreviewBasis }
	| { kind: "ready"; basis: PreviewBasis; preview: ReviewPolicyImportPreview }
	| { kind: "error"; basis: PreviewBasis; message: string };

function FilePicker({
	label,
	file,
	accept,
	onChange,
	optional,
}: {
	label: string;
	file: File | null;
	accept: string;
	onChange: (file: File | null) => void;
	optional?: boolean;
}) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<div className={rowActions}>
			<Button size="dialog" onClick={() => input.current?.click()}>
				Choose {label.toLowerCase()}…
			</Button>
			<input
				ref={input}
				type="file"
				accept={accept}
				className="hidden"
				aria-label={label}
				onChange={(event) => {
					const selected = event.currentTarget.files?.[0];
					event.currentTarget.value = "";
					if (selected) onChange(selected);
				}}
			/>
			<p className={helpText}>{file?.name ?? (optional ? "Optional" : "Required")}</p>
			{optional && file ? (
				<Button size="dialog" variant="ghost" onClick={() => onChange(null)}>
					Remove settings file
				</Button>
			) : null}
		</div>
	);
}

export function ReviewPolicyImport({ host, value, onChange, onShowProfileSave }: Props) {
	const [scopeFile, setScopeFile] = useState<File | null>(null);
	const [settingsFile, setSettingsFile] = useState<File | null>(null);
	const [state, setState] = useState<ImportState>({ kind: "idle" });
	const request = useRef(0);
	const stale =
		"basis" in state &&
		(state.basis.value !== value ||
			state.basis.hostId !== host.id ||
			state.basis.provider !== host.provider ||
			state.basis.baseUrl !== host.baseUrl ||
			state.basis.username !== host.username);

	function resetPreview() {
		request.current++;
		setState({ kind: "idle" });
	}

	async function previewFiles() {
		if (!scopeFile) return;
		const current = ++request.current;
		const basis = { hostId: host.id, provider: host.provider, baseUrl: host.baseUrl, username: host.username, value };
		setState({ kind: "loading", basis });
		try {
			const preview = await readReviewPolicyImport(host, value, scopeFile, settingsFile);
			if (current === request.current) setState({ kind: "ready", basis, preview });
		} catch (error) {
			if (current === request.current) {
				setState({
					kind: "error",
					basis,
					message: error instanceof Error ? error.message : "Could not preview these files.",
				});
			}
		}
	}

	if (host.provider !== "bitbucket_server") return null;
	return (
		<SettingsDisclosure title="Import dashboard settings">
			<p className={helpText}>
				Choose the Markdown repository list and, optionally, a settings JSON file. Only checked repositories will be
				tracked on this host. Files are read locally; your host username won’t change.
			</p>
			<FilePicker
				label="Repository list"
				file={scopeFile}
				accept=".md,.markdown,text/markdown,text/plain"
				onChange={(file) => {
					setScopeFile(file);
					resetPreview();
				}}
			/>
			<FilePicker
				label="Dashboard settings JSON"
				file={settingsFile}
				accept=".json,application/json"
				optional
				onChange={(file) => {
					setSettingsFile(file);
					resetPreview();
				}}
			/>
			<p className={helpText}>
				To add <code>compoundTerms</code>, <code>codeOwnersRepositories</code>, or <code>codeOwnersBot</code>, use a
				separate copy for Quarterdeck. The dashboard rejects extra fields, so leave its original settings file
				unchanged.
			</p>
			{stale ? (
				<p className={helpText} role="status">
					The host or draft changed. Preview these files again before applying.
				</p>
			) : null}
			{!stale && state.kind === "error" ? <WorkError>{state.message}</WorkError> : null}
			{!stale && state.kind === "ready" ? (
				<ReviewPolicyImportDetails
					preview={state.preview}
					onSubstringChange={(term, enabled) => {
						setState((current) =>
							current.kind === "ready" && current.basis === state.basis
								? { ...current, preview: setReviewPolicyImportSubstring(current.preview, term, enabled) }
								: current,
						);
					}}
				/>
			) : null}
			{state.kind === "applied" && state.value === value ? (
				<p className={helpText} role="status">
					Applied to the draft. Save the Work profile to keep the changes.
				</p>
			) : null}
			<div className={rowActions}>
				<Button
					size="dialog"
					disabled={!scopeFile || (!stale && state.kind === "loading")}
					onClick={() => void previewFiles()}
				>
					{!stale && state.kind === "loading" ? "Reading files…" : "Preview import"}
				</Button>
				{state.kind === "applied" && state.value === value && (
					<Button size="dialog" variant="primary" onClick={onShowProfileSave}>
						Go to Save profile
					</Button>
				)}
				{!stale && state.kind === "ready" ? (
					<Button
						size="dialog"
						variant="primary"
						onClick={() => {
							onChange(state.preview.value);
							setScopeFile(null);
							setSettingsFile(null);
							setState({ kind: "applied", value: state.preview.value });
						}}
					>
						Apply to draft
					</Button>
				) : null}
			</div>
		</SettingsDisclosure>
	);
}
