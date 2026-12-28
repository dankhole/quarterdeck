import { lstat, open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
	workActionSchema,
	workCostSummarySchema,
	workCredentialSlotSchema,
	workItemSchema,
	workItemStateSchema,
	workItemTaskLinkSchema,
	workListItemsResponseSchema,
	workProfileSettingsSchema,
	workSourceHealthSchema,
	workSourceKindSchema,
	workSuggestionSchema,
} from "../core/api/work.js";
import { ensurePrivateDirectories } from "../core/private-directory.js";
import { lockedFileSystem } from "../fs/locked-file-system.js";
import { isNodeError } from "../fs/node-error.js";
import { assertRuntimeWriteAdmission } from "../state/runtime-write-admission.js";
import { jenkinsStopsSchema } from "./work-jenkins-health.js";

const catalogSchema = z.object({
	activeProfileId: z.uuid().nullable().catch(null),
	profiles: z
		.array(z.unknown())
		.default([])
		.transform((rows) =>
			rows.flatMap((row) => {
				const parsed = workProfileSettingsSchema.extend({ id: z.uuid() }).safeParse(row);
				if (parsed.success) return [parsed.data];
				// Retain the identity of a corrupt settings entry so it can be deleted.
				const identity = z
					.object({ id: z.uuid(), name: z.string().trim().min(1).max(80).catch("Damaged Work profile") })
					.safeParse(row);
				return identity.success
					? [workProfileSettingsSchema.parse({ ...identity.data, paused: true, createdAt: 0, updatedAt: 0 })]
					: [];
			}),
		),
});
export type WorkCatalog = z.infer<typeof catalogSchema>;

const itemRecordSchema = z.object({
	item: workItemSchema,
	outOfScope: z.boolean().optional(),
	/** Reclassify on the next successful read, without automating settings-only changes. */
	reviewPending: z.boolean().optional(),
	ruleState: workItemStateSchema,
	resumeState: workItemStateSchema.nullable().default(null),
	resumeStateSource: workItemSchema.shape.stateSource.nullable().default(null),
	snoozeUntilChange: z.boolean().default(false),
	ownGroupKey: z.string().nullable(),
	subjects: z.object({
		people: z.array(z.string()),
		bots: z.array(z.string()),
		channels: z.array(z.string()),
		repository: z.string().nullable(),
		author: z.string().nullable(),
	}),
	inactiveSince: z.number().nullable().default(null),
	waitingOnMessageId: z.string().nullable().default(null),
});
export type WorkStoredItem = z.infer<typeof itemRecordSchema>;

const storedActionSchema = workActionSchema.extend({
	destination: z.string().max(64).nullable().default(null),
	approvedTargetId: workItemSchema.shape.id.optional(),
	approvedSourceVersion: workItemSchema.shape.sourceVersion.optional(),
});
export type WorkStoredAction = z.infer<typeof storedActionSchema>;

function healthyRecords<T extends z.ZodType>(schema: T) {
	return z.preprocess(
		(input) => (Array.isArray(input) ? input.filter((entry) => schema.safeParse(entry).success) : input),
		z.array(schema),
	);
}

function splitActions(raw: unknown) {
	const actions: WorkStoredAction[] = [];
	const invalid: unknown[] = [];
	const rows = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
	for (const row of rows) {
		const parsed = storedActionSchema.safeParse(row);
		if (parsed.success && Array.isArray(raw)) actions.push(parsed.data);
		else invalid.push(row);
	}
	return { actions, invalid };
}

function actionPatch(input: unknown): unknown {
	return input !== null && typeof input === "object" && "actions" in input ? input.actions : undefined;
}

const contentRecordSchema = workItemSchema.pick({ id: true, body: true, messages: true });
const dispositionSchema = z.object({
	id: z.string(),
	source: workItemSchema.shape.source,
	sourceKey: z.string().max(512),
	state: workItemStateSchema,
	hostId: z.string().optional(),
	title: z.string().max(1000),
	url: workItemSchema.shape.url,
	sourceClosed: z.boolean(),
	stateSource: workItemSchema.shape.stateSource,
	attentionVersion: z.string().max(128),
	updatedAt: z.number(),
	taskLinks: z.array(workItemTaskLinkSchema).max(20),
});
export type WorkDisposition = z.infer<typeof dispositionSchema>;
const queueIndexSchema = z.object({ queued: z.number().int().nonnegative(), active: z.number().int().nonnegative() });
const filesSchema = z.object({
	items: z
		.object({
			revision: z.number().int().nonnegative().default(0),
			records: healthyRecords(itemRecordSchema).default([]),
			dispositions: healthyRecords(dispositionSchema).default([]),
		})
		.prefault({}),
	content: healthyRecords(contentRecordSchema).default([]),
	// Cleanup needs only the open PR identities, not the entire item index or content.
	reviews: z.array(workItemSchema).nullable().default(null),
	suggestions: healthyRecords(workSuggestionSchema).default([]),
	queue: queueIndexSchema.default({ queued: 0, active: 0 }),
	credentials: z.array(workCredentialSlotSchema).nullable().default(null),
	actions: healthyRecords(storedActionSchema).default([]),
	cursors: z
		.object({
			sources: z
				.partialRecord(
					workSourceKindSchema,
					z.object({
						cursor: z.unknown(),
						health: workSourceHealthSchema,
						lastReadAt: z.number().optional(),
						jenkinsStops: jenkinsStopsSchema.optional(),
					}),
				)
				.default({}),
			credentialSlots: z.array(workCredentialSlotSchema).default([]),
			notifications: workListItemsResponseSchema.shape.notifications.unwrap().default([]),
		})
		.prefault({}),
	costs: z.array(workCostSummarySchema).default([]),
});
// Partial transaction patches must not default absent files: they mean “keep the existing file”.
const journalSchema = z.strictObject({
	items: filesSchema.shape.items.unwrap().optional(),
	content: filesSchema.shape.content.unwrap().optional(),
	reviews: filesSchema.shape.reviews.unwrap().optional(),
	suggestions: filesSchema.shape.suggestions.unwrap().optional(),
	queue: queueIndexSchema.optional(),
	credentials: filesSchema.shape.credentials.unwrap().optional(),
	actions: filesSchema.shape.actions.unwrap().optional(),
	cursors: filesSchema.shape.cursors.unwrap().optional(),
	costs: filesSchema.shape.costs.unwrap().optional(),
});
const catalogJournalSchema = z.object({ catalog: catalogSchema, profileId: z.uuid(), patch: journalSchema });
const fileNames = Object.keys(filesSchema.shape) as Array<keyof WorkProfileFiles>;
export type WorkProfileFiles = z.infer<typeof filesSchema>;

function hydrate(items: WorkProfileFiles): WorkProfileFiles {
	const content = new Map(items.content.map((entry) => [entry.id, entry]));
	for (const { item } of items.items.records) {
		const body = content.get(item.id);
		if (!body) continue;
		item.body = body.body;
		item.messages = body.messages;
	}
	return items;
}

function onDisk(data: WorkProfileFiles): WorkProfileFiles {
	const content: WorkProfileFiles["content"] = [];
	const records = data.items.records.map((record) => {
		const { id, body, messages } = record.item;
		if (body !== null || messages.length) content.push({ id, body, messages });
		return { ...record, item: { ...record.item, body: null, messages: [] } };
	});
	const queued = data.suggestions.filter((entry) => entry.status === "queued").length;
	const running = data.suggestions.filter((entry) => entry.status === "running").length;
	return {
		...data,
		content,
		reviews: records
			.filter(
				({ item }) => item.facet.source === "pull_request" && item.facet.state === "open" && !item.sourceClosed,
			)
			.map(({ item }) => item),
		queue: { queued, active: queued + running },
		credentials: data.cursors.credentialSlots,
		items: { ...data.items, records },
	};
}

async function readJson(path: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as unknown;
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return undefined;
		throw error;
	}
}

async function readRawActions(path: string): Promise<unknown> {
	try {
		return await readJson(path);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		return readFile(path, "utf8");
	}
}

async function flushPath(path: string, flags: "r" | "r+") {
	const handle = await open(path, flags);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

function flushDirectory(path: string) {
	// Node cannot open directories for fsync on Windows. Flush file contents there,
	// then rely on filesystem rename ordering as in project state transactions.
	return process.platform === "win32" ? Promise.resolve() : flushPath(path, "r");
}

/** One runtime owns Work; readers and writers share a short local queue. Disk commits also hold the state-home write admission and lock. */
export class WorkStore {
	readonly root: string;
	private tail: Promise<unknown> = Promise.resolve();
	private readonly privatePaths = new Set<string>();

	constructor(
		stateHome: string,
		private readonly prepareDirectories = ensurePrivateDirectories,
	) {
		this.root = join(stateHome, "work");
	}

	private enqueue<T>(read: () => Promise<T>): Promise<T> {
		const result = this.tail.then(read);
		this.tail = result.catch(() => {});
		return result;
	}

	private locked<T>(operation: () => Promise<T>): Promise<T> {
		return lockedFileSystem.withLock({ path: this.root, serializeInProcess: true }, operation);
	}

	private write<T>(operation: () => Promise<T>): Promise<T> {
		return this.enqueue(() =>
			this.locked(async () => {
				await this.recoverCatalog();
				return operation();
			}),
		);
	}

	private readOperation<T>(operation: () => Promise<T>): Promise<T> {
		return this.enqueue(async () => {
			if ((await readJson(this.catalogJournalPath())) !== undefined) await this.locked(() => this.recoverCatalog());
			return operation();
		});
	}

	private async save(path: string, value: unknown): Promise<void> {
		assertRuntimeWriteAdmission(path);
		const dir = dirname(path);
		const paths = [this.root, ...(dir === this.root ? [] : [join(this.root, "profiles"), dir])];
		const pending = [...new Set(paths)].filter((entry) => !this.privatePaths.has(entry));
		for (const entry of pending) {
			const info = await lstat(entry).catch((error: unknown) => {
				if (isNodeError(error, "ENOENT")) return null;
				throw error;
			});
			if (info && !info.isDirectory()) throw new Error("Work storage is not a private directory.");
		}
		if (pending.length) await this.prepareDirectories(pending);
		for (const entry of pending) this.privatePaths.add(entry);
		return lockedFileSystem.writeJsonFileAtomic(path, value, { lock: null, mode: 0o600, compact: true });
	}

	private catalogJournalPath() {
		return join(this.root, "catalog-transaction.json");
	}

	private async recoverCatalog() {
		const path = this.catalogJournalPath();
		const pending = await readJson(path);
		if (pending === undefined) return;
		const { catalog, profileId, patch } = catalogJournalSchema.parse(pending);
		const rawPatch = typeof pending === "object" && pending !== null && "patch" in pending ? pending.patch : null;
		if (patch.actions) await this.preserveActionEvidence(profileId, actionPatch(rawPatch));
		await flushPath(path, "r+");
		await flushDirectory(this.root);
		const profilePath = this.profilePath(profileId);
		for (const name of fileNames) {
			if (patch[name] === undefined) continue;
			const file = join(profilePath, `${name}.json`);
			await this.save(file, patch[name]);
			await flushPath(file, "r+");
		}
		if (Object.keys(patch).length) {
			await flushDirectory(profilePath);
			await flushDirectory(dirname(profilePath));
		}
		const catalogPath = join(this.root, "profiles.json");
		await this.save(catalogPath, catalog);
		await flushPath(catalogPath, "r+");
		await flushDirectory(this.root);
		assertRuntimeWriteAdmission(path);
		await rm(path);
		await flushDirectory(this.root);
	}

	private profilePath(id: string): string {
		return join(this.root, "profiles", z.uuid().parse(id));
	}

	private async loadCatalog(): Promise<WorkCatalog> {
		return catalogSchema.parse((await readJson(join(this.root, "profiles.json"))) ?? {});
	}

	catalog(): Promise<WorkCatalog> {
		return this.readOperation(() => this.loadCatalog());
	}

	updateCatalog<T>(update: (catalog: WorkCatalog) => T): Promise<T> {
		return this.write(async () => {
			const catalog = await this.loadCatalog();
			const result = update(catalog);
			await this.save(join(this.root, "profiles.json"), catalogSchema.parse(catalog));
			return result;
		});
	}

	private async readFiles(id: string, selected = fileNames): Promise<WorkProfileFiles> {
		const path = this.profilePath(id);
		const journal = journalSchema.parse((await readJson(join(path, "transaction.json"))) ?? {});
		const entries = await Promise.all(
			fileNames
				.filter((name) => selected.includes(name))
				.map(async (name) => {
					const file = join(path, `${name}.json`);
					return [
						name,
						journal[name] ??
							(name === "actions" ? splitActions(await readRawActions(file)).actions : await readJson(file)),
					] as const;
				}),
		);
		return filesSchema.parse(Object.fromEntries(entries));
	}

	read(id: string): Promise<WorkProfileFiles> {
		return this.readOperation(async () => hydrate(await this.readFiles(id)));
	}

	readIndex(id: string): Promise<WorkProfileFiles> {
		return this.readOperation(() => this.readFiles(id, ["items"]));
	}

	readMaintenanceIndex(id: string): Promise<WorkProfileFiles> {
		return this.readOperation(() => this.readFiles(id, ["items", "cursors"]));
	}

	readOpenReviewItems(id: string): Promise<z.infer<typeof workItemSchema>[]> {
		return this.readOperation(async () => {
			const projection = await this.readFiles(id, ["reviews"]).catch(() => null);
			if (projection?.reviews) return projection.reviews;
			// Existing stores predate the projection. Never assume a damaged legacy index is empty.
			const { items } = await this.readFiles(id, ["items"]);
			return items.records.flatMap(({ item }) =>
				item.facet.source === "pull_request" && item.facet.state === "open" && !item.sourceClosed ? [item] : [],
			);
		});
	}

	readCursors(id: string): Promise<WorkProfileFiles> {
		return this.readOperation(() => this.readFiles(id, ["cursors"]));
	}

	readActions(id: string): Promise<WorkProfileFiles["actions"]> {
		return this.readOperation(async () => (await this.readFiles(id, ["actions"])).actions);
	}

	private quarantinePath(id: string) {
		return join(this.profilePath(id), "actions-quarantine.json");
	}

	private async preserveActionEvidence(id: string, pendingActions?: unknown) {
		const path = this.profilePath(id);
		const raw = splitActions(await readRawActions(join(path, "actions.json")));
		const invalid = [...raw.invalid, ...splitActions(pendingActions).invalid];
		if (!invalid.length) return raw;
		const quarantinePath = this.quarantinePath(id);
		const existing = z.array(z.unknown()).parse((await readJson(quarantinePath)) ?? []);
		const merged = [...new Map([...existing, ...invalid].map((entry) => [JSON.stringify(entry), entry])).values()];
		await this.save(quarantinePath, merged);
		await flushPath(quarantinePath, "r+");
		await flushDirectory(path);
		return raw;
	}

	private async repairStoredActions(id: string) {
		const raw = await this.preserveActionEvidence(id);
		if (raw.invalid.length) await this.save(join(this.profilePath(id), "actions.json"), raw.actions);
	}

	async countQuarantinedActions(id: string): Promise<number> {
		const invalid = await this.readOperation(async () => {
			const path = this.profilePath(id);
			const journal = await readJson(join(path, "transaction.json"));
			return (
				splitActions(await readRawActions(join(path, "actions.json"))).invalid.length +
				splitActions(actionPatch(journal)).invalid.length
			);
		});
		if (invalid)
			await this.write(async () => {
				await this.finishProfileTransaction(id);
				await this.repairStoredActions(id);
			});
		return this.readOperation(
			async () => z.array(z.unknown()).parse((await readJson(this.quarantinePath(id))) ?? []).length,
		);
	}

	readSuggestions(id: string): Promise<WorkProfileFiles["suggestions"]> {
		return this.readOperation(async () => (await this.readFiles(id, ["suggestions"])).suggestions);
	}

	async readCredentialSlots(id: string): Promise<NonNullable<WorkProfileFiles["credentials"]>> {
		return this.readOperation(async () => {
			const path = this.profilePath(id);
			const receipt = journalSchema.parse((await readJson(join(path, "transaction.json"))) ?? {});
			const slots = receipt.credentials ?? (await readJson(join(path, "credentials.json")));
			if (slots != null) return z.array(workCredentialSlotSchema).parse(slots);
			return (await this.readFiles(id, ["cursors"])).cursors.credentialSlots;
		});
	}

	async hasQueuedSuggestions(id: string, includeRunning = false) {
		return this.readOperation(async () => {
			const path = this.profilePath(id);
			const receipt = journalSchema.parse((await readJson(join(path, "transaction.json"))) ?? {});
			const index = receipt.queue ?? (await readJson(join(path, "queue.json")));
			if (index !== undefined) {
				const state = queueIndexSchema.parse(index);
				return (includeRunning ? state.active : state.queued) > 0;
			}
			const { suggestions } = await this.readFiles(id, ["suggestions"]);
			return suggestions.some(
				(entry) => entry.status === "queued" || (includeRunning && entry.status === "running"),
			);
		});
	}

	private async install(path: string, journal: z.infer<typeof journalSchema>): Promise<void> {
		const transactionPath = join(path, "transaction.json");
		// An executing action is the durable admission receipt for an outside write.
		// Never send while its claim could be lost by an interrupted disk install.
		if (journal.actions) {
			await flushPath(transactionPath, "r+");
			await flushDirectory(path);
			await flushDirectory(dirname(path));
			await flushDirectory(this.root);
		}
		for (const name of fileNames) {
			if (journal[name] === undefined) continue;
			const file = join(path, `${name}.json`);
			await this.save(file, journal[name]);
			if (journal.actions) await flushPath(file, "r+");
		}
		if (journal.actions) await flushDirectory(path);
		assertRuntimeWriteAdmission(path);
		await rm(transactionPath);
		if (journal.actions) await flushDirectory(path);
	}

	/** Commit settings and the data invalidated by the settings as one recovery record. */
	updateProfile(
		id: string,
		profile: WorkCatalog["profiles"][number],
		update: (data: WorkProfileFiles) => void,
	): Promise<void> {
		return this.write(async () => {
			const catalog = await this.loadCatalog();
			if (!catalog.profiles.some((entry) => entry.id === id)) return;
			await this.finishProfileTransaction(id);
			await this.repairStoredActions(id);
			const raw = await this.readFiles(id);
			const before = fileNames.map((name) => JSON.stringify(raw[name]));
			update(hydrate(raw));
			const patch = this.patchFor(raw, before) ?? {};
			catalog.profiles = catalog.profiles.map((entry) => (entry.id === id ? profile : entry));
			await this.save(this.catalogJournalPath(), catalogJournalSchema.parse({ catalog, profileId: id, patch }));
			await this.recoverCatalog();
		});
	}

	private async finishProfileTransaction(id: string) {
		const path = this.profilePath(id);
		const pending = await readJson(join(path, "transaction.json"));
		if (pending !== undefined) {
			const patch = journalSchema.parse(pending);
			if (patch.actions) await this.preserveActionEvidence(id, actionPatch(pending));
			await this.install(path, patch);
		}
	}

	private patchFor(data: WorkProfileFiles, before: readonly string[]) {
		const encoded = onDisk(data);
		const changed = fileNames.filter((name, index) => JSON.stringify(encoded[name]) !== before[index]);
		if (changed.length === 0) return null;
		encoded.items.revision++;
		return journalSchema.parse(
			Object.fromEntries([...new Set([...changed, "items" as const])].map((name) => [name, encoded[name]])),
		);
	}

	update<T>(
		id: string,
		update: (data: WorkProfileFiles, profile: WorkCatalog["profiles"][number]) => T,
	): Promise<T | undefined> {
		return this.write(async () => {
			const profile = (await this.loadCatalog()).profiles.find((entry) => entry.id === id);
			if (!profile) return undefined;
			const path = this.profilePath(id);
			await this.finishProfileTransaction(id);
			await this.repairStoredActions(id);
			const data = await this.readFiles(id);
			const before = fileNames.map((name) => JSON.stringify(data[name]));
			const result = update(hydrate(data), profile);
			const journal = this.patchFor(data, before);
			if (!journal) return result;
			if (Object.keys(journal).length === 1) {
				await this.save(join(path, "items.json"), journal.items);
			} else {
				await this.save(join(path, "transaction.json"), journal);
				await this.install(path, journal);
			}
			return result;
		});
	}

	updateIndex<T>(id: string, update: (items: WorkProfileFiles["items"]) => T): Promise<T | undefined> {
		return this.write(async () => {
			if (!(await this.loadCatalog()).profiles.some((entry) => entry.id === id)) return undefined;
			await this.finishProfileTransaction(id);
			const { items } = await this.readFiles(id, ["items"]);
			const before = JSON.stringify(items);
			const result = update(items);
			if (JSON.stringify(items) !== before) {
				items.revision++;
				await this.save(join(this.profilePath(id), "items.json"), items);
			}
			return result;
		});
	}

	/** Action receipts don't depend on large content or the suggestion and cost files. */
	updateActionRecords<T>(id: string, update: (actions: WorkStoredAction[]) => T): Promise<T | undefined> {
		return this.write(async () => {
			if (!(await this.loadCatalog()).profiles.some((entry) => entry.id === id)) return undefined;
			await this.finishProfileTransaction(id);
			await this.repairStoredActions(id);
			const data = await this.readFiles(id, ["actions", "items"]);
			const before = JSON.stringify(data.actions);
			const result = update(data.actions);
			if (JSON.stringify(data.actions) === before) return result;
			const path = this.profilePath(id);
			const journal = journalSchema.parse({
				actions: data.actions,
				items: { ...data.items, revision: data.items.revision + 1 },
			});
			await this.save(join(path, "transaction.json"), journal);
			await this.install(path, journal);
			return result;
		});
	}

	removeProfile(id: string): Promise<void> {
		return this.write(async () => {
			const catalog = await this.loadCatalog();
			const path = this.profilePath(id);
			assertRuntimeWriteAdmission(path);
			await rm(path, { recursive: true, force: true });
			this.privatePaths.delete(path);
			catalog.profiles = catalog.profiles.filter((profile) => profile.id !== id);
			if (catalog.activeProfileId === id) catalog.activeProfileId = catalog.profiles[0]?.id ?? null;
			await this.save(join(this.root, "profiles.json"), catalog);
		});
	}

	clear(): Promise<void> {
		return this.write(async () => {
			assertRuntimeWriteAdmission(this.root);
			await rm(this.root, { recursive: true, force: true });
			this.privatePaths.clear();
		});
	}
}
