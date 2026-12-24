import { type Dirent, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Session, WebContents } from "electron";
import { MARKDOWN_DOCUMENT_ORIGIN, MARKDOWN_DOCUMENT_URL } from "../../src/shared/markdown-document-contract.js";

const csp = [
	"default-src 'none'",
	"script-src 'self'",
	// CodeMirror mounts its scoped styles in the document at runtime.
	"style-src 'self' 'unsafe-inline'",
	"connect-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
	"frame-ancestors 'none'",
].join("; ");

const assetPattern = /^[A-Za-z0-9_-]+\.(?:js|css)$/u;

function packagedAssets(path: string): Dirent[] {
	try {
		return readdirSync(path, { withFileTypes: true });
	} catch {
		// A missing Markdown build must not prevent the board from starting.
		return [];
	}
}

/** Only the standalone build's entry and actual packaged JS/CSS names are routable. */
export function installMarkdownStaticSession(
	session: Session,
	assetsPath: string,
	getContents: (id: number) => WebContents | undefined,
): () => void {
	const assets = new Map([[MARKDOWN_DOCUMENT_URL, { path: join(assetsPath, "index.html"), type: "text/html" }]]);
	const assetsDirectory = join(assetsPath, "assets");
	for (const entry of packagedAssets(assetsDirectory)) {
		if (!entry.isFile() || !assetPattern.test(entry.name)) continue;
		assets.set(`${MARKDOWN_DOCUMENT_ORIGIN}/assets/${entry.name}`, {
			path: join(assetsDirectory, entry.name),
			type: entry.name.endsWith(".js") ? "text/javascript" : "text/css",
		});
	}

	session.protocol.handle("app", async (request) => {
		const asset = assets.get(request.url);
		if (!asset || request.method !== "GET") return new Response(null, { status: 404 });
		try {
			const contents = await readFile(asset.path);
			return new Response(new Uint8Array(contents), {
				headers: {
					"Content-Type": `${asset.type}; charset=utf-8`,
					"Content-Security-Policy": csp,
					"X-Content-Type-Options": "nosniff",
					"Cache-Control": "no-store",
				},
			});
		} catch {
			return new Response(null, { status: 404 });
		}
	});
	session.webRequest.onBeforeRequest({ urls: ["<all_urls>"] }, (request, callback) => {
		const contents = request.webContentsId === undefined ? undefined : getContents(request.webContentsId);
		const asset = assets.get(request.url);
		const allowed =
			contents &&
			!contents.isDestroyed() &&
			asset &&
			request.method === "GET" &&
			(asset.type === "text/html"
				? request.resourceType === "mainFrame"
				: request.frame === contents.mainFrame &&
					contents.mainFrame.url === MARKDOWN_DOCUMENT_URL &&
					(request.initiatorOrigin === undefined || request.initiatorOrigin === MARKDOWN_DOCUMENT_ORIGIN) &&
					request.resourceType === (asset.type === "text/javascript" ? "script" : "stylesheet"));
		callback({ cancel: !allowed });
	});
	session.setPermissionCheckHandler(() => false);
	session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
	session.setDevicePermissionHandler(() => false);
	session.setDisplayMediaRequestHandler((_request, callback) => callback({}));
	session.on("will-download", (event) => event.preventDefault());
	// Leave deny policies installed on this dedicated partition after revoking its sole protocol handler.
	return () => session.protocol.unhandle("app");
}
