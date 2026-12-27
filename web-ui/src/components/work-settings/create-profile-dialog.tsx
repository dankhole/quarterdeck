import type { WorkProfileTemplate } from "@runtime-contract";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { helpText, TextField, WorkError } from "./fields";

export function CreateProfileDialog({
	template,
	busy,
	onCreate,
	onClose,
}: {
	template: WorkProfileTemplate | null;
	busy: boolean;
	onCreate: (name: string, template: WorkProfileTemplate | null) => Promise<boolean>;
	onClose: () => void;
}) {
	const descriptionId = useId();
	const [name, setName] = useState(template?.name ?? "");
	const [failed, setFailed] = useState(false);
	const submit = async () => {
		const trimmed = name.trim();
		if (!trimmed || busy) return;
		setFailed(!(await onCreate(trimmed, template)));
	};
	return (
		<Dialog
			open
			contentAriaDescribedBy={descriptionId}
			onOpenChange={(next) => {
				if (!next && !busy) onClose();
			}}
		>
			<DialogHeader title={template ? "Import Work profile" : "Create Work profile"} />
			<form
				className="flex min-h-0 flex-col"
				onSubmit={(event) => {
					event.preventDefault();
					void submit();
				}}
			>
				<DialogBody className="grid grid-cols-1 gap-3">
					<DialogDescription id={descriptionId} className={helpText}>
						{template
							? "The imported profile is paused with AI suggestions turned off. Account identities, tokens, and project routes are not imported. Review the settings and add your own accounts before resuming it."
							: "A profile keeps its own connections, watched sources, and AI settings."}
					</DialogDescription>
					<TextField label="New profile name" value={name} maxLength={80} disabled={busy} onChange={setName} />
					{failed ? (
						<WorkError>
							Could not create the profile. Check the template’s connection URLs and try again.
						</WorkError>
					) : null}
				</DialogBody>
				<DialogFooter>
					<Button size="dialog" disabled={busy} onClick={onClose}>
						Cancel
					</Button>
					<Button size="dialog" type="submit" variant="primary" disabled={!name.trim() || busy}>
						{template ? "Import profile" : "Create profile"}
					</Button>
				</DialogFooter>
			</form>
		</Dialog>
	);
}
