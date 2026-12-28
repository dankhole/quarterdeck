import type { RuntimeListFilesResponse } from "@/runtime/types";
import { type FileTreeDirectoryPages, type FileTreeListingPages, mergeDirectoryPage } from "./file-tree-pages";

type DirectoryResult = RuntimeListFilesResponse | null;
type DirectoryRequestKind = "load" | "append";

interface DirectoryRequest {
	directory: string;
	kind: DirectoryRequestKind;
	allowCollapsed: boolean;
	resolve: (data: DirectoryResult) => void;
}

interface LoadedDirectory {
	data: RuntimeListFilesResponse;
	count: number;
}

/** Serializes each directory and caps active-scope listing fanout at two requests. */
export class FileTreeLoader {
	pages: FileTreeDirectoryPages = {};
	/** Reuse the last listing snapshot for projection; loading and errors always come from pages. */
	listingPages: FileTreeListingPages = this.pages;
	visible = new Set([""]);
	private queue: DirectoryRequest[] = [];
	private pending = new Map<string, Partial<Record<DirectoryRequestKind, Promise<DirectoryResult>>>>();
	private inFlight = new Set<string>();
	private generation = 0;
	private active = false;
	private loadedPageCounts = new Map<string, number>();

	constructor(
		private readonly fetchPage: (directory: string, cursor?: string) => Promise<RuntimeListFilesResponse>,
		private readonly publish: () => void,
	) {}

	start(): void {
		this.active = true;
	}

	stop(): void {
		this.active = false;
		this.generation += 1;
		for (const request of this.queue) request.resolve(null);
		this.queue = [];
		this.pending.clear();
		// Stopped requests may still finish, but only the current generation owns these slots.
		this.inFlight.clear();
		this.pages = Object.fromEntries(
			Object.entries(this.pages).map(([directory, page]) => [directory, { ...page, loading: false }]),
		);
	}

	load(directory: string, append = false, allowCollapsed = false): Promise<DirectoryResult> {
		if (!this.active) return Promise.resolve(null);
		const pending = this.pending.get(directory) ?? {};
		// A poll can use either pending result, but a poll cannot satisfy Load more.
		const existing = pending.append ?? (!append ? pending.load : undefined);
		if (existing) return existing;
		if (append && !this.pages[directory]?.data?.nextCursor) return Promise.resolve(null);
		const kind = append ? "append" : "load";
		const promise = new Promise<DirectoryResult>((resolve) => {
			const request: DirectoryRequest = { directory, kind, allowCollapsed, resolve };
			if (append) this.queue.unshift(request);
			else this.queue.push(request);
		});
		pending[kind] = promise;
		this.pending.set(directory, pending);
		const previous = this.pages[directory] ?? { data: null, loading: false, error: null };
		this.pages = {
			...this.pages,
			[directory]: {
				...previous,
				loading: true,
				loadingVisible: append || !previous.data || Boolean(previous.error),
			},
		};
		this.publish();
		this.drain();
		return promise;
	}

	async refresh(directory: string): Promise<DirectoryResult> {
		const generation = this.generation;
		const pending = this.pending.get(directory);
		let outstanding = pending?.append ?? pending?.load;
		while (outstanding) {
			await outstanding;
			if (generation !== this.generation) return null;
			// A continuation queued while the refresh was waiting may follow the first request.
			outstanding = this.pending.get(directory)?.append;
		}
		return await this.load(directory, false, true);
	}

	private async fetchDirectory(
		request: DirectoryRequest,
		previous: DirectoryResult,
		cursor: string | undefined,
		generation: number,
	): Promise<LoadedDirectory | null> {
		const previousCount = this.loadedPageCounts.get(request.directory) ?? 1;
		const desiredCount = previousCount + (cursor ? 1 : 0);
		let page = await this.fetchPage(request.directory, cursor);
		if (!this.active || generation !== this.generation) return null;
		if (previous?.snapshotId === page.snapshotId) {
			return { data: mergeDirectoryPage(previous, page, Boolean(cursor)), count: desiredCount };
		}
		// Restore only the depth the user already requested. Keep the old projection
		// visible until this bounded replacement is complete, including empty pages.
		let data = page;
		let count = 1;
		for (let examined = 1; data.nextCursor && count < desiredCount; examined += 1) {
			if (examined >= desiredCount)
				throw new Error("Directory changed repeatedly while restoring loaded pages. Retry.");
			if (
				!this.active ||
				generation !== this.generation ||
				(!request.allowCollapsed && !this.visible.has(request.directory))
			)
				return null;
			page = await this.fetchPage(request.directory, data.nextCursor);
			if (!this.active || generation !== this.generation) return null;
			const sameSnapshot = data.snapshotId === page.snapshotId;
			data = mergeDirectoryPage(data, page, true);
			count = sameSnapshot ? count + 1 : 1;
		}
		return { data, count };
	}

	private drain(): void {
		while (this.active && this.inFlight.size < 2) {
			const index = this.queue.findIndex(({ directory, kind }) => {
				if (this.inFlight.has(directory)) return false;
				return kind !== "append" || !this.pending.get(directory)?.load;
			});
			if (index < 0) return;
			const request = this.queue.splice(index, 1)[0]!;
			const { directory, kind } = request;
			const previous = this.pages[directory]!;
			// Use the current cursor after any pending poll has restored the loaded pages.
			const cursor = kind === "append" ? (previous.data?.nextCursor ?? undefined) : undefined;
			if ((!request.allowCollapsed && !this.visible.has(directory)) || (kind === "append" && !cursor)) {
				this.complete(request, previous.data, previous.error);
				request.resolve(null);
				continue;
			}
			this.inFlight.add(directory);
			void this.run(request, cursor, this.generation);
		}
	}

	private async run(request: DirectoryRequest, cursor: string | undefined, generation: number): Promise<void> {
		const { directory } = request;
		let result: LoadedDirectory | null = null;
		let error = this.pages[directory]?.error ?? null;
		try {
			result = await this.fetchDirectory(request, this.pages[directory]?.data ?? null, cursor, generation);
			if (result) error = null;
		} catch (cause) {
			error = cause instanceof Error ? cause : new Error(String(cause));
		}
		if (!this.active || generation !== this.generation) {
			request.resolve(null);
			return;
		}
		this.inFlight.delete(directory);
		if (result) this.loadedPageCounts.set(directory, result.count);
		this.complete(request, result?.data ?? this.pages[directory]?.data ?? null, error);
		request.resolve(result?.data ?? null);
		this.drain();
	}

	private complete(request: DirectoryRequest, data: DirectoryResult, error: Error | null): void {
		const { directory, kind } = request;
		const pending = this.pending.get(directory)!;
		delete pending[kind];
		const appending = Boolean(pending.append);
		if (!appending && !pending.load) this.pending.delete(directory);
		const previousData = this.pages[directory]?.data;
		this.pages = {
			...this.pages,
			[directory]: { data, error, loading: appending, loadingVisible: appending },
		};
		if (data !== previousData) this.listingPages = this.pages;
		this.publish();
	}
}
