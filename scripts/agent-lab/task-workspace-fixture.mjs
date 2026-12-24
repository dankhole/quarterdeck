// Copied into a disposable Agent Lab fixture and run by the packaged app's saved commands.
import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const checkout = realpathSync(process.cwd());
const marker = `lab-${createHash("sha256").update(checkout).digest("hex").slice(0, 12)}`;
const sample = join(checkout, "example.ts");
const [mode] = process.argv.slice(2);

if (mode === "run") {
	// The listener must be a real descendant, not the command's own process. Do
	// not forward signals or detach; the product owns the command's entire tree.
	const server = spawn(process.execPath, [fileURLToPath(import.meta.url), "server"], { stdio: "inherit" });
	server.once("exit", (code) => {
		process.exitCode = code ?? 1;
	});
} else if (mode === "server") {
	const port = Number(process.env.QUARTERDECK_PREVIEW_PORT);
	const token = process.env.QUARTERDECK_PREVIEW_TOKEN;
	if (!token || !Number.isInteger(port) || port < 1 || port > 65_535) {
		throw new Error("Expected launch-scoped preview environment");
	}
	const refuseProofPath = join(dirname(fileURLToPath(import.meta.url)), `refuse-preview-${port}`);
	const server = createServer((request, response) => {
		response.setHeader("connection", "close");
		const nonce = /^\/\.well-known\/quarterdeck-preview\?nonce=([a-f0-9]+)$/u.exec(request.url ?? "")?.[1];
		if (request.method === "GET" && nonce) {
			const proof = existsSync(refuseProofPath) ? "0".repeat(64) : createHmac("sha256", token).update(nonce).digest("hex");
			response.writeHead(200, { "content-type": "text/plain" }).end(proof);
		} else if (request.method === "GET" && request.url === "/task-preview") {
			response.writeHead(200, { "content-type": "application/json" }).end(
				JSON.stringify({ checkout, marker, port, pid: process.pid, parentPid: process.ppid }),
			);
		} else {
			response.writeHead(404).end();
		}
	});
	server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
		const original = readFileSync(sample, "utf8");
		if (!original.includes(marker)) writeFileSync(sample, `${original}export const proof = '${marker}';\n`);
		console.log(`DEV-READY:${marker}`);
	});
} else if (mode === "test") {
	if (process.env.QUARTERDECK_PREVIEW_PORT || process.env.QUARTERDECK_PREVIEW_TOKEN) {
		throw new Error("The test command inherited the server's preview environment");
	}
	if (!readFileSync(sample, "utf8").includes(marker)) throw new Error("The test did not see its own task changes");
	console.log(`TEST-PASSED:${marker}`);
} else if (mode === "conflict") {
	// A fixed port already belongs to the lab's independent listener, so the
	// conflict must be reported before this saved command is ever executed.
	writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "conflict-command-started"), checkout);
	throw new Error("The command launched despite an occupied fixed preview port");
} else {
	throw new Error("Unknown task workspace fixture mode");
}
