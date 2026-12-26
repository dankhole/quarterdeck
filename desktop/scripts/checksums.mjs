import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export async function sha256File(path) {
	const hash = createHash("sha256");
	// Reduce read round trips on the large Electron and Node executables
	// without allocating megabyte buffers for every staged npm file.
	const highWaterMark = path.endsWith(".exe") ? 1024 * 1024 : undefined;
	for await (const chunk of createReadStream(path, { highWaterMark })) hash.update(chunk);
	return hash.digest("hex");
}
