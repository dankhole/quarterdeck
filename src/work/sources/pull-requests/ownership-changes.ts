import { z } from "zod";
import type { HostReader } from "./http.js";
import { invalid, type Read } from "./model.js";
import { bitbucketPages } from "./pagination.js";

const filePath = z.object({
	toString: z.string().refine((path) => {
		return !/[\\\p{Cc}]/u.test(path) && path.split("/").every((part) => part && part !== "." && part !== "..");
	}),
});
const change = z.object({
	type: z.enum(["ADD", "MODIFY", "DELETE", "MOVE", "RENAME", "COPY"]),
	path: filePath,
	srcPath: filePath.nullish(),
});

export function containsPath(root: string, path: string): boolean {
	return path === root || path.startsWith(`${root}/`);
}

export async function readChangedPaths(host: HostReader, pullPath: string): Promise<Read<Set<string>>> {
	const coverage = await bitbucketPages(host, `${pullPath}/changes`, {}, { requireComplete: true });
	if (coverage.failure) return { ok: false, failure: coverage.failure };
	if (!coverage.started || !coverage.values.length) return invalid("Bitbucket did not return changed paths.");
	const destinations = new Set<string>();
	const paths = new Set<string>();
	for (const raw of coverage.values) {
		const parsed = change.safeParse(raw);
		if (!parsed.success) return invalid("Bitbucket returned an unsupported change type or invalid changed path.");
		const { type, path, srcPath } = parsed.data;
		if (!srcPath && (type === "MOVE" || type === "RENAME" || type === "COPY")) {
			return invalid("Bitbucket did not return both paths for a moved, renamed or copied file.");
		}
		if (destinations.has(path.toString)) return invalid("Bitbucket returned a repeated changed file.");
		destinations.add(path.toString);
		paths.add(path.toString);
		if (srcPath) paths.add(srcPath.toString);
	}
	return { ok: true, value: paths };
}
