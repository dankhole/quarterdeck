import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
	AlertDialog,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { TextField, WorkError } from "./fields";

/** Mount only while open so cancelling always clears the confirmation text. */
export function TypedConfirmation({
	title,
	description,
	phrase,
	busy,
	onClose,
	onConfirm,
}: {
	title: string;
	description: string;
	phrase: string;
	busy: boolean;
	onClose: () => void;
	onConfirm: (confirmation: string) => Promise<boolean>;
}) {
	const [typed, setTyped] = useState("");
	const [failed, setFailed] = useState(false);
	const confirm = async () => {
		if (typed !== phrase || busy) return;
		setFailed(false);
		if (await onConfirm(typed)) onClose();
		else setFailed(true);
	};
	return (
		<AlertDialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
		>
			<AlertDialogHeader>
				<AlertDialogTitle>{title}</AlertDialogTitle>
			</AlertDialogHeader>
			<AlertDialogBody className="gap-3">
				<AlertDialogDescription>{description}</AlertDialogDescription>
				<TextField label={`Type ${phrase} to confirm`} value={typed} disabled={busy} onChange={setTyped} />
				{failed ? (
					<WorkError>Could not complete the deletion. Check your system credential store and try again.</WorkError>
				) : null}
			</AlertDialogBody>
			<AlertDialogFooter>
				<AlertDialogCancel asChild>
					<Button size="dialog" disabled={busy}>
						Cancel
					</Button>
				</AlertDialogCancel>
				<Button size="dialog" variant="danger" disabled={busy || typed !== phrase} onClick={() => void confirm()}>
					{busy ? "Deleting…" : title}
				</Button>
			</AlertDialogFooter>
		</AlertDialog>
	);
}
