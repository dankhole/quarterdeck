import { z } from "zod";
import type { WorkTrackedRepository } from "../../../core/api/work.js";
import { repositoryKey } from "./observation.js";

const repoProgressSchema = z.object({
	lastFullCheckAt: z.number().finite().nonnegative().nullable(),
	covered: z.boolean(),
	/** Resume after the last finished PR number; open rows and closure checks share this ordering. */
	resumeAfter: z.number().int().nonnegative().nullable(),
	hadErrors: z.boolean(),
});
const cursorSchema = z.object({
	version: z.literal(1),
	nextRepository: z.string().nullable(),
	repositories: z.record(z.string(), repoProgressSchema),
});
type Progress = z.infer<typeof repoProgressSchema>;

function emptyProgress(): Progress {
	return { lastFullCheckAt: null, covered: false, resumeAfter: null, hadErrors: false };
}

/** Each repository gets a turn; a repository interrupted mid-scan resumes at its next PR. */
export class RepositoryRotation {
	readonly ordered: WorkTrackedRepository[];
	private readonly progress: Map<string, Progress>;
	private nextRepository: string | null = null;

	constructor(repositories: WorkTrackedRepository[], input: unknown) {
		const previous = cursorSchema.safeParse(input).data;
		const offset = Math.max(
			0,
			repositories.findIndex((repo) => repositoryKey(repo) === previous?.nextRepository),
		);
		this.ordered = [...repositories.slice(offset), ...repositories.slice(0, offset)];
		this.progress = new Map(
			repositories.map((repo) => {
				const key = repositoryKey(repo);
				return [key, previous?.repositories[key] ?? emptyProgress()];
			}),
		);
	}

	forRepository(repository: WorkTrackedRepository): Progress {
		return this.progress.get(repositoryKey(repository)) ?? emptyProgress();
	}

	resumeAt(index: number): void {
		const next = this.ordered[index] ?? this.ordered[0];
		this.nextRepository = next ? repositoryKey(next) : null;
	}

	get covered(): boolean {
		return [...this.progress.values()].every((progress) => progress.covered);
	}

	cursor(complete: boolean): z.infer<typeof cursorSchema> {
		return {
			version: 1,
			nextRepository: this.nextRepository,
			repositories: Object.fromEntries(
				[...this.progress].map(([key, progress]) => [key, { ...progress, covered: !complete && progress.covered }]),
			),
		};
	}
}
