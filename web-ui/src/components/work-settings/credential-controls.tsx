import {
	type WorkCredentialSlot,
	type WorkCredentialStatus,
	type WorkProfileResponse,
	workSetCredentialRequestSchema,
} from "@runtime-contract";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { DIALOG_FIELD_LABEL_CLASS, DIALOG_INPUT_CLASS } from "@/components/ui/dialog-form-styles";
import type { RunWorkOperation } from "@/hooks/work-settings/use-work-operation";
import { workSettingsQueries } from "@/hooks/work-settings/work-settings-queries";
import { helpText, rowActions, WorkError } from "./fields";

interface CredentialControlsProps {
	profileId: string;
	/** Saved profile revision the connection was loaded from; the runtime rejects tokens for a changed connection. */
	profileUpdatedAt: number;
	slot: WorkCredentialSlot;
	label: string;
	secretName?: "token" | "key";
	test?: { disabled?: boolean } | false;
	status: WorkCredentialStatus | undefined;
	waitingForSave: boolean;
	run: RunWorkOperation;
	onUpdated: (response: WorkProfileResponse) => void;
}

type ConnectionTest = Awaited<ReturnType<typeof workSettingsQueries.testConnection>>;
const tokenLimit = workSetCredentialRequestSchema.shape.secret.maxLength ?? 4096;

export function CredentialControls({
	profileId,
	profileUpdatedAt,
	slot,
	label,
	secretName = "token",
	test: testOptions = {},
	status,
	waitingForSave,
	run,
	onUpdated,
}: CredentialControlsProps) {
	const id = useId();
	const input = useRef<HTMLInputElement>(null);
	const [error, setError] = useState<string | null>(null);
	const [test, setTest] = useState<ConnectionTest | null>(null);
	const [testing, setTesting] = useState(false);
	const canRemove = status?.status === "saved";
	const canWrite = !waitingForSave && (status?.status === "missing" || canRemove);
	const statusLabel = {
		saved: secretName === "token" ? "Token saved" : "Key saved",
		missing: `No ${secretName} saved`,
		unavailable: "System credential store unavailable",
	};

	const changeToken = (setting: boolean) => {
		if (setting ? !canWrite : !canRemove) return;
		void run(async () => {
			const element = input.current;
			const secret = setting ? element?.value : undefined;
			if (element) element.value = "";
			setError(null);
			setTest(null);
			if (setting && (!secret?.trim() || secret.length > tokenLimit)) {
				setError(`Enter a ${secretName} first.`);
				return;
			}
			try {
				const response = secret
					? await workSettingsQueries.setCredential(profileId, slot, secret, profileUpdatedAt)
					: await workSettingsQueries.clearCredential(profileId, slot);
				onUpdated(response);
				const nextStatus = response.credentials.find((entry) => entry.slot === slot)?.status;
				if (nextStatus !== (setting ? "saved" : "missing"))
					setError(`Could not confirm the ${secretName} update. Check your system credential store.`);
			} catch {
				// A transport error may contain the submitted input. Never render or log it.
				setError(`Could not update the ${secretName}. Check your system credential store and try again.`);
			}
		});
	};

	const testConnection = () => {
		void run(async () => {
			setTest(null);
			setError(null);
			setTesting(true);
			try {
				setTest(await workSettingsQueries.testConnection(profileId, slot));
			} catch {
				setError("Could not test this connection. Try again.");
			} finally {
				setTesting(false);
			}
		});
	};

	return (
		<div className="space-y-1.5">
			<label htmlFor={id} className={DIALOG_FIELD_LABEL_CLASS}>
				{label}
			</label>
			<div className={rowActions}>
				<input
					id={id}
					ref={input}
					type="password"
					autoComplete="new-password"
					spellCheck={false}
					maxLength={tokenLimit}
					disabled={!canWrite}
					aria-describedby={`${id}-status`}
					className={cn(DIALOG_INPUT_CLASS, "max-w-60 flex-1 basis-36")}
				/>
				<Button size="dialog" disabled={!canWrite} onClick={() => changeToken(true)}>
					Save {secretName}
				</Button>
				{testOptions !== false && (
					<Button
						size="dialog"
						disabled={waitingForSave || !canRemove || testOptions.disabled}
						onClick={testConnection}
					>
						{testing ? "Testing connection…" : "Test connection"}
					</Button>
				)}
				{canRemove ? (
					<Button size="dialog" variant="ghost" onClick={() => changeToken(false)}>
						Remove {secretName}
					</Button>
				) : null}
			</div>
			<p id={`${id}-status`} role="status" className={helpText}>
				{waitingForSave
					? `Save the profile before setting or testing this ${secretName}.`
					: status
						? statusLabel[status.status]
						: "Credential status not available"}
			</p>
			{!waitingForSave && test ? (
				test.ok ? (
					<p role="status" className={helpText}>
						{test.identity ? `Connected as ${test.identity}` : "Connected"}
					</p>
				) : (
					<WorkError>
						{test.message || "Connection test failed."}
						{test.identity ? ` Reported account: ${test.identity}.` : null}
					</WorkError>
				)
			) : null}
			{error ? <WorkError>{error}</WorkError> : null}
		</div>
	);
}
