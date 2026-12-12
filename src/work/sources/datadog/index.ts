import { z } from "zod";
import type {
	WorkSourceConnector,
	WorkSourceContext,
	WorkSourceFailure,
	WorkSourceObservation,
	WorkSourceSyncResult,
} from "../../types.js";
import { connectDatadog, testDatadogConnection } from "./client.js";
import {
	advanceAttention,
	DATADOG_PAGE_SIZE,
	digest,
	monitorAttentionSchema,
	monitorId,
	monitorSchema,
	monitorSourceKey,
	readMonitor,
	type SearchMonitor,
	searchPageSchema,
	searchQuery,
	toMonitorObservation,
} from "./monitors.js";

const MONITORS = "/api/v1/monitor";
// Stay below the runtime's shared budget. Reserve enough calls to finish a search page before moving the cursor.
const REQUESTS_PER_CHECK = 100;
const CHECK_LIMIT = "The Datadog check reached its request limit and will resume on the next check.";
const monitorIdsSchema = z.array(z.int().positive());
const cursorSchema = z.object({
	site: z.string(),
	attention: z.record(z.string(), monitorAttentionSchema),
	scan: z
		.object({
			filter: z.string(),
			// Null once search is complete, so budget-limited verification can resume without redoing search.
			page: z.int().nonnegative().nullable(),
			lastPage: z.string().nullable(),
			pending: monitorIdsSchema,
			excluded: monitorIdsSchema,
		})
		.nullable(),
});

async function syncDatadog(context: WorkSourceContext): ReturnType<WorkSourceConnector["sync"]> {
	const connection = await connectDatadog(context);
	if (!connection.ok) return connection;
	const client = connection.data;
	const watch = context.profile.watch.datadog;
	const query = searchQuery(watch);
	const filter = digest([query, watch.includeMuted]);
	const saved = cursorSchema.safeParse(context.cursor).data;
	const previous = saved?.site === client.site ? saved : undefined;
	const scan = previous?.scan?.filter === filter ? previous.scan : null;
	const open = new Set(context.openSourceKeys.map(monitorId).filter((id) => id !== null));
	const pending = new Set(scan ? scan.pending : open);
	const excluded = new Set(scan?.excluded);
	const attention = new Map(Object.entries(previous?.attention ?? {}));
	let page = scan ? scan.page : query === null ? null : 0;
	let lastPage = scan?.lastPage ?? null;
	const observations = new Map<number, WorkSourceObservation>();
	const closed = new Set<string>();
	let remaining = REQUESTS_PER_CHECK;
	let restartScan = false;

	function result(complete: boolean, warning: string | null): WorkSourceSyncResult {
		if (complete)
			for (const id of attention.keys())
				if (!open.has(Number(id)) && !observations.has(Number(id))) attention.delete(id);
		return {
			observations: [...observations.values()],
			closedKeys: [...closed],
			outOfScopeKeys: complete ? [...excluded].filter((id) => open.has(id)).map(monitorSourceKey) : [],
			complete,
			warning,
			cursor: {
				site: client.site,
				attention: Object.fromEntries(attention),
				scan:
					complete || restartScan
						? null
						: { filter, page, lastPage, pending: [...pending], excluded: [...excluded] },
			} satisfies z.infer<typeof cursorSchema>,
		};
	}

	function failed(failure: WorkSourceFailure) {
		return { ok: false as const, failure, partialResult: result(false, failure.message) };
	}

	async function inspectMonitor(id: number, row: SearchMonitor | null): Promise<WorkSourceFailure | null> {
		if (row?.muted && !watch.includeMuted && !open.has(id)) return null;
		remaining--;
		const withGroups = row !== null && (watch.includeMuted || !row.muted);
		const response = await client.get(`${MONITORS}/${id}`, withGroups ? { group_states: "all" } : undefined);
		if (!response.ok) {
			// A monitor can disappear between listing and reading it. Missing is not recovered.
			if (response.status !== 404) return response.failure;
			pending.delete(id);
			return null;
		}
		const monitor = monitorSchema.safeParse(response.data).data;
		if (!monitor || monitor.id !== id) return { kind: "error", message: "Datadog returned invalid monitor data." };
		pending.delete(id);
		excluded.delete(id);
		const now = context.now();
		const reading = readMonitor(monitor, watch, now, withGroups, row ?? undefined);
		const recovered = open.has(id) && reading.state === "OK";
		const watched =
			row !== null &&
			reading.state !== "Unknown" &&
			reading.state !== "OK" &&
			watch.states.includes(reading.state) &&
			(watch.includeMuted || !reading.muted);
		if (recovered || watched || open.has(id)) {
			const current = advanceAttention(reading, attention.get(String(id)), now);
			attention.set(String(id), current);
			if (recovered || watched)
				observations.set(id, toMonitorObservation(client.webBase, monitor, reading, current.version));
		}
		if (recovered) closed.add(monitorSourceKey(id));
		else if (!watched && open.has(id)) excluded.add(id);
		return null;
	}

	while (page !== null && remaining >= DATADOG_PAGE_SIZE + 1) {
		remaining--;
		const response = await client.get(`${MONITORS}/search`, {
			query: query ?? "",
			page: String(page),
			per_page: String(DATADOG_PAGE_SIZE),
			sort: "name,asc",
		});
		if (!response.ok) return failed(response.failure);
		const search = searchPageSchema.safeParse(response.data).data;
		const pageId = search && digest(search.monitors.map(({ id }) => id).sort((a, b) => a - b));
		if (
			!search ||
			search.metadata.page !== page ||
			(search.metadata.page_count <= page && (page > 0 || search.monitors.length > 0)) ||
			(search.metadata.page_count > page + 1 && search.monitors.length === 0) ||
			pageId === lastPage
		) {
			// The result list may have changed between checks. Start a new sweep rather than skipping this page.
			restartScan = true;
			return failed({ kind: "error", message: "Datadog returned inconsistent monitor search pagination." });
		}
		for (const row of search.monitors) {
			const failure = await inspectMonitor(row.id, row);
			if (failure) return failed(failure);
		}
		lastPage = pageId ?? null;
		page = search.metadata.page_count > page + 1 ? page + 1 : null;
	}

	if (page !== null) return { ok: true, result: result(false, CHECK_LIMIT) };
	// A state-filtered search omits recovered monitors. Get previously open monitors directly, never close on absence.
	for (const id of pending) {
		if (!open.has(id)) {
			pending.delete(id);
			continue;
		}
		if (remaining <= 0) return { ok: true, result: result(false, CHECK_LIMIT) };
		const failure = await inspectMonitor(id, null);
		if (failure) return failed(failure);
	}
	return { ok: true, result: result(true, null) };
}

export function createDatadogSourceConnector(): WorkSourceConnector {
	return {
		source: "datadog",
		isConfigured: (profile) => profile.connections.datadog !== null,
		sync: syncDatadog,
		async testConnection(context, slot) {
			if (slot !== "datadog_api" && slot !== "datadog_app")
				return { ok: false, message: "Select a Datadog credential to test.", identity: null };
			const connection = await connectDatadog(context);
			return connection.ok
				? testDatadogConnection(connection.data)
				: { ok: false, message: connection.failure.message, identity: null };
		},
	};
}
