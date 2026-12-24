/** Bounds native file-open requests received before installation and the editor windows are ready. */
export class MarkdownOpenRequests {
	private readonly pending = new Set<string>();
	private readonly opening = new Set<string>();
	private deliver: ((path: string) => Promise<void>) | null = null;
	private onSettled: (() => void) | undefined;

	hasPending(): boolean {
		return this.pending.size > 0 || this.opening.size > 0;
	}

	accept(path: string): void {
		if (!path || path.length > 4096 || this.pending.size + this.opening.size >= 16 || this.opening.has(path)) return;
		this.pending.add(path);
		this.drain();
	}

	attach(deliver: (path: string) => Promise<void>, onSettled?: () => void): void {
		this.deliver = deliver;
		this.onSettled = onSettled;
		this.drain();
	}

	private drain(): void {
		const deliver = this.deliver;
		if (!deliver) return;
		for (const path of this.pending) {
			this.pending.delete(path);
			this.opening.add(path);
			void Promise.resolve()
				.then(() => deliver(path))
				.catch(() => undefined)
				.finally(() => {
					this.opening.delete(path);
					if (!this.hasPending()) this.onSettled?.();
				});
		}
	}
}
