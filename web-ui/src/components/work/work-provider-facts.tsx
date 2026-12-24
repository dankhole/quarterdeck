import type {
	WorkDatadogFacet,
	WorkItem,
	WorkJenkinsFacet,
	WorkOutlookFacet,
	WorkPagerDutyFacet,
} from "@runtime-contract";
import type { ReactNode } from "react";
import { IntegrationExternalLink } from "@/components/integrations/integration-external-link";
import { safeWorkHttpsUrl } from "@/hooks/work/safe-work-url";
import { formatWorkDateTime } from "./work-suggestions";

function Fact({ label, children }: { label: string; children: ReactNode }) {
	if (children == null || children === "") return null;
	return (
		<div className="grid grid-cols-[minmax(5.5rem,auto)_minmax(0,1fr)] gap-3 wrap-anywhere">
			<dt className="text-text-secondary">{label}</dt>
			<dd>{children}</dd>
		</div>
	);
}

const date = (value: number | null) => (value === null ? null : formatWorkDateTime(value));
const timeWindow = (start: number | null, end: number | null) => [date(start), date(end)].filter(Boolean).join(" – ");

const buildResult: Record<WorkJenkinsFacet["result"], string> = {
	FAILURE: "Failed",
	UNSTABLE: "Unstable",
	ABORTED: "Aborted",
	SUCCESS: "Passed",
	RUNNING: "Running",
	NOT_BUILT: "Not built",
	UNKNOWN: "Unknown",
};
const dutyStatus: Record<WorkPagerDutyFacet["status"], string> = {
	triggered: "Triggered",
	acknowledged: "Acknowledged",
	resolved: "Resolved",
	upcoming: "Upcoming",
	on_call: "On call",
	ended: "Ended",
};

function JenkinsFacts({ facet }: { facet: WorkJenkinsFacet }) {
	return (
		<>
			<Fact label="Build">{`${facet.jobName} #${facet.buildNumber}`}</Fact>
			<Fact label="Result">{buildResult[facet.result]}</Fact>
			<Fact label="Branch">{facet.branch}</Fact>
			<Fact label="Commit">{facet.commit && <code>{facet.commit}</code>}</Fact>
			<Fact label="Culprits">{facet.culprits.join(", ")}</Fact>
			<Fact label="Failing streak">{facet.failingStreak > 0 ? facet.failingStreak : null}</Fact>
			<Fact label="Failures">
				{facet.failures.length > 0 ? (
					<ul className="list-disc pl-4">
						{facet.failures.map((failure, index) => (
							<li key={`${index}:${failure}`}>{failure}</li>
						))}
					</ul>
				) : null}
			</Fact>
		</>
	);
}

function PagerDutyFacts({ facet }: { facet: WorkPagerDutyFacet }) {
	return (
		<>
			<Fact label="Status">{dutyStatus[facet.status]}</Fact>
			<Fact label="Urgency">{facet.urgency === "high" ? "High" : facet.urgency === "low" ? "Low" : null}</Fact>
			<Fact label="Service">{facet.serviceName ?? facet.serviceId}</Fact>
			<Fact label={facet.entity === "oncall" ? "On call" : "Assignees"}>{facet.assignees.join(", ")}</Fact>
			<Fact label="Schedule">{facet.scheduleName}</Fact>
			<Fact label="Shift">{timeWindow(facet.shiftStart, facet.shiftEnd)}</Fact>
		</>
	);
}

function DatadogFacts({ facet }: { facet: WorkDatadogFacet }) {
	return (
		<>
			<Fact label="State">{facet.muted ? `${facet.state} · Muted` : facet.state}</Fact>
			<Fact label="Priority">{facet.priority === null ? null : `P${facet.priority}`}</Fact>
			<Fact label="Groups">
				{facet.groups.length > 0 ? (
					<ul className="list-disc pl-4">
						{facet.groups.map(({ name, status }, index) => (
							<li key={`${index}:${name}`}>
								{name} · {status}
							</li>
						))}
					</ul>
				) : null}
			</Fact>
			<Fact label="Tags">{facet.tags.join(", ")}</Fact>
		</>
	);
}

const importance = { low: "Low", normal: "Normal", high: "High" } as const;

function mailboxLabel({ name, address }: NonNullable<WorkOutlookFacet["from"]>): string {
	return name && name !== address ? `${name} <${address}>` : address;
}

function OutlookFacts({ facet }: { facet: WorkOutlookFacet }) {
	if (facet.entity === "mail") {
		const { from, sender } = facet;
		const sentOnBehalf = from && sender && from.address.toLowerCase() !== sender.address.toLowerCase();
		return (
			<>
				<Fact label="From">
					{sentOnBehalf
						? `${mailboxLabel(sender)} on behalf of ${mailboxLabel(from)}`
						: from
							? mailboxLabel(from)
							: sender
								? mailboxLabel(sender)
								: "Unknown sender"}
					{facet.externalSender && (
						<span className="block font-medium text-readable-status-orange">External sender</span>
					)}
				</Fact>
				<Fact label="Received">{date(facet.receivedAt)}</Fact>
				<Fact label="Importance">{importance[facet.importance]}</Fact>
				<Fact label="Flag">{facet.flagged ? "Flagged" : "Not flagged"}</Fact>
			</>
		);
	}
	return (
		<>
			<Fact label="When">{timeWindow(facet.start, facet.end)}</Fact>
			<Fact label="Organizer">{facet.organizer}</Fact>
			<Fact label="Attendees">{facet.attendeeCount}</Fact>
			<Fact label="Location">{facet.location}</Fact>
		</>
	);
}

export function WorkProviderFacts({ facet }: { facet: WorkItem["facet"] }) {
	const joinUrl =
		facet.source === "outlook" && facet.entity === "event" && !facet.isCancelled
			? safeWorkHttpsUrl(facet.onlineMeetingUrl)
			: null;
	const joinHost = joinUrl ? new URL(joinUrl).host : null;
	let facts: ReactNode;
	switch (facet.source) {
		case "jenkins":
			facts = <JenkinsFacts facet={facet} />;
			break;
		case "pagerduty":
			facts = <PagerDutyFacts facet={facet} />;
			break;
		case "datadog":
			facts = <DatadogFacts facet={facet} />;
			break;
		case "outlook":
			facts = <OutlookFacts facet={facet} />;
			break;
		default:
			return null;
	}
	return (
		<div className="min-w-0 space-y-2">
			<dl className="space-y-1">{facts}</dl>
			{joinUrl && (
				<IntegrationExternalLink
					url={joinUrl}
					label={`Join meeting on ${joinHost}`}
					className="rounded-md border border-border px-2.5 py-1.5"
				>
					Join <span className="text-text-secondary">· {joinHost}</span>
				</IntegrationExternalLink>
			)}
		</div>
	);
}
