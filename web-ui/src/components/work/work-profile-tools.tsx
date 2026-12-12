import type { WorkCostSummary, WorkSuggestion } from "@runtime-contract";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { DIALOG_INPUT_CLASS } from "@/components/ui/dialog-form-styles";
import { getWorkApi, useWorkActionHistory, useWorkDailySummary } from "@/hooks/work/work-queries";
import { WorkActionSummary } from "./work-actions";
import { SUGGESTION_LABEL, WorkSuggestionCard } from "./work-suggestions";

export function WorkActionHistory({
	profileId,
	visible,
	onOpenItem,
}: {
	profileId: string;
	visible: boolean;
	onOpenItem: (itemId: string) => void;
}) {
	const history = useWorkActionHistory(profileId, visible);
	const quarantined = history.data?.quarantinedCount ?? 0;
	return (
		<section className="overflow-y-auto p-4 text-sm" aria-label="Action history">
			<h2 className="mb-3 text-lg font-semibold">Action history</h2>
			{quarantined > 0 && (
				<p role="status" className="mb-3 text-text-secondary">
					{quarantined === 1
						? "1 damaged action record was set aside; it was not sent again."
						: `${quarantined} damaged action records were set aside; they were not sent again.`}
				</p>
			)}
			{history.isError ? (
				<p role="alert">
					Could not load action history.{" "}
					<Button
						size="sm"
						onClick={() => {
							void history.refetch();
						}}
					>
						Retry
					</Button>
				</p>
			) : !history.data ? (
				<p role="status">Loading actions…</p>
			) : history.data.actions.length === 0 ? (
				<p className="text-text-secondary">No actions recorded.</p>
			) : (
				<ul className="divide-y divide-border">
					{history.data.actions.map((action) => (
						<li key={action.id} className="space-y-1 py-3">
							<WorkActionSummary action={action} />
							<Button size="sm" variant="ghost" onClick={() => onOpenItem(action.itemId)}>
								Open work item
							</Button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

export function WorkDailySummary({
	profileId,
	visible,
	disabled,
	initial,
	onChanged,
}: {
	profileId: string;
	visible: boolean;
	disabled: boolean;
	initial: WorkSuggestion | undefined;
	onChanged: () => void;
}) {
	const dailyQuery = useWorkDailySummary(profileId, visible);
	const [requested, setRequested] = useState<WorkSuggestion | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const latest = dailyQuery.data ?? initial;
	const daily = !requested || (latest && latest.createdAt >= requested.createdAt) ? latest : requested;
	return (
		<section className="space-y-3 overflow-y-auto p-4 text-sm" aria-label="Daily summary">
			<h2 className="text-lg font-semibold">Daily summary</h2>
			{daily ? (
				<WorkSuggestionCard suggestion={daily} />
			) : dailyQuery.isLoading ? (
				<p role="status">Loading summary…</p>
			) : (
				<p className="text-text-secondary">No summary prepared yet.</p>
			)}
			{error && (
				<p role="alert" className="text-readable-status-orange">
					{error}
				</p>
			)}
			{dailyQuery.isError && !daily && (
				<p role="alert" className="text-readable-status-orange">
					Could not load daily summaries.
				</p>
			)}
			<Button
				variant="primary"
				size="sm"
				disabled={disabled || pending || daily?.status === "queued" || daily?.status === "running"}
				onClick={() => {
					setPending(true);
					setError(null);
					void getWorkApi()
						.requestSuggestion.mutate({ profileId, itemId: null, feature: "daily_summary" })
						.then((result) => {
							setRequested(result);
							void dailyQuery.refetch();
							onChanged();
						})
						.catch((cause: unknown) =>
							setError(cause instanceof Error ? cause.message : "Could not prepare the summary."),
						)
						.finally(() => setPending(false));
				}}
			>
				Prepare daily summary
			</Button>
		</section>
	);
}

export function WorkCostFooter({ cost }: { cost: WorkCostSummary }) {
	return (
		<footer className="flex flex-wrap items-baseline gap-x-3 border-t border-border px-4 py-1.5 text-xs text-text-secondary">
			<details>
				<summary className="cursor-pointer tabular-nums">
					AI cost today: ${cost.estimatedUsd.toFixed(3)} · {cost.totalRuns} runs
				</summary>
				<ul className="mt-1 space-y-1">
					{Object.entries(cost.byFeature)
						.filter(([, value]) => value > 0)
						.map(([feature, value]) => (
							<li key={feature}>
								{SUGGESTION_LABEL[feature as keyof typeof SUGGESTION_LABEL]}: ${value.toFixed(3)}
							</li>
						))}
				</ul>
			</details>
			{cost.automaticStoppedReason && (
				<span className="text-readable-status-orange">{cost.automaticStoppedReason}</span>
			)}
		</footer>
	);
}

export function NewWaitingDialog({
	profileId,
	onClose,
	onCreated,
}: {
	profileId: string;
	onClose: () => void;
	onCreated: () => void;
}) {
	const [title, setTitle] = useState("");
	const [askedOf, setAskedOf] = useState("");
	const [date, setDate] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
		>
			<DialogHeader title="Wait for a reply" />
			<DialogBody className="space-y-2 text-sm">
				<label className="block">
					What are you waiting for?
					<input
						className={DIALOG_INPUT_CLASS}
						value={title}
						maxLength={500}
						onChange={(event) => setTitle(event.target.value)}
					/>
				</label>
				<label className="block">
					Waiting on (optional)
					<input
						className={DIALOG_INPUT_CLASS}
						value={askedOf}
						maxLength={255}
						onChange={(event) => setAskedOf(event.target.value)}
					/>
				</label>
				<label className="block">
					Follow up on (optional)
					<input
						className={DIALOG_INPUT_CLASS}
						value={date}
						type="date"
						onChange={(event) => setDate(event.target.value)}
					/>
				</label>
				{error && (
					<p role="alert" className="text-readable-status-orange">
						{error}
					</p>
				)}
			</DialogBody>
			<DialogFooter>
				<Button size="dialog" disabled={busy} onClick={onClose}>
					Cancel
				</Button>
				<Button
					size="dialog"
					variant="primary"
					disabled={busy || !title.trim()}
					onClick={() => {
						setBusy(true);
						void getWorkApi()
							.createWaiting.mutate({
								profileId,
								title: title.trim(),
								askedOf: askedOf.trim() || null,
								followUpAt: date ? new Date(`${date}T09:00:00`).getTime() : null,
								originItemId: null,
							})
							.then(() => {
								onCreated();
								onClose();
							})
							.catch(() => setError("Could not add the waiting item. Try again."))
							.finally(() => setBusy(false));
					}}
				>
					Add waiting item
				</Button>
			</DialogFooter>
		</Dialog>
	);
}
