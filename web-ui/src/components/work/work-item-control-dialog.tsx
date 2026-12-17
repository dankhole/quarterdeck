import type { WorkNoiseRule, WorkTaskTemplate } from "@runtime-contract";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { DIALOG_INPUT_CLASS } from "@/components/ui/dialog-form-styles";

export type WorkItemPanel = "task" | "ask" | "snooze" | "mute";
export interface WorkMuteOption {
	kind: WorkNoiseRule["kind"];
	value: string;
	label: string;
}

export function WorkItemControlDialog({
	panel,
	busy,
	templates,
	option,
	setOption,
	question,
	setQuestion,
	options,
	error,
	blockedReason,
	onClose,
	onConfirm,
}: {
	panel: WorkItemPanel;
	busy: boolean;
	templates: WorkTaskTemplate[];
	option: string;
	setOption: (value: string) => void;
	question: string;
	setQuestion: (value: string) => void;
	options: WorkMuteOption[];
	error: string | null;
	blockedReason?: string;
	onClose: () => void;
	onConfirm: () => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(isOpen) => {
				if (!isOpen && !busy) onClose();
			}}
		>
			<DialogHeader
				title={
					panel === "task"
						? "Start task"
						: panel === "ask"
							? "Ask a follow-up"
							: panel === "snooze"
								? "Snooze item"
								: "Mute work"
				}
			/>
			<DialogBody className="space-y-3 text-sm">
				{panel === "task" && (
					<label className="block space-y-1">
						Template
						<select
							aria-label="Template"
							className={DIALOG_INPUT_CLASS}
							value={option}
							onChange={(event) => setOption(event.target.value)}
						>
							{templates.map((template) => (
								<option key={template.id} value={template.id}>
									{template.name}
									{template.openEditor ? "" : template.startAgent ? " (create and start)" : " (create now)"}
								</option>
							))}
							<option value="">No template</option>
						</select>
					</label>
				)}
				{panel === "ask" && (
					<label className="block space-y-1">
						Question
						<textarea
							className={cn(DIALOG_INPUT_CLASS, "h-auto py-2")}
							value={question}
							maxLength={5000}
							rows={4}
							onChange={(event) => setQuestion(event.target.value)}
						/>
					</label>
				)}
				{panel === "snooze" && (
					<label className="block space-y-1">
						Until
						<select
							className={DIALOG_INPUT_CLASS}
							value={option}
							onChange={(event) => setOption(event.target.value)}
						>
							<option value="hour">In one hour</option>
							<option value="tomorrow">In 24 hours</option>
							<option value="change">Something changes</option>
						</select>
					</label>
				)}
				{panel === "mute" && (
					<label className="block space-y-1">
						What to hide
						<select
							className={DIALOG_INPUT_CLASS}
							value={option}
							onChange={(event) => setOption(event.target.value)}
						>
							<option value="item">Only this item</option>
							{options.map((entry, index) => (
								<option key={`${entry.kind}:${entry.value}`} value={index}>
									{entry.label}
								</option>
							))}
						</select>
					</label>
				)}
				{blockedReason && (
					<p role="status" className="text-text-secondary">
						{blockedReason}
					</p>
				)}
				{error && (
					<p role="alert" className="text-readable-status-orange">
						{error}
					</p>
				)}
			</DialogBody>
			<DialogFooter>
				<Button size="dialog" disabled={busy} onClick={() => onClose()}>
					Cancel
				</Button>
				<Button
					size="dialog"
					variant="primary"
					disabled={busy || !!blockedReason || (panel === "ask" && !question.trim())}
					onClick={onConfirm}
				>
					{panel === "task" ? "Continue" : panel === "ask" ? "Ask" : panel === "snooze" ? "Snooze" : "Mute"}
				</Button>
			</DialogFooter>
		</Dialog>
	);
}
