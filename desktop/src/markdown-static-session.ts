import { type Dirent, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Session, WebContents } from "electron";
import { MARKDOWN_DOCUMENT_ORIGIN, MARKDOWN_DOCUMENT_URL } from "../../src/shared/markdown-document-contract.js";

const csp = [
	"default-src 'none'",
	"script-src 'self'",
	"font-src 'self'",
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

/** Only the standalone entry, its scripts/styles and the bundled UI font are routable. */
export function installMarkdownStaticSession(
	session: Session,
	assetsPath: string,
	getContents: (id: number) => WebContents | undefined,
	allowCopy = false,
): () => void {
	const assets = new Map([
		[MARKDOWN_DOCUMENT_URL, { path: join(assetsPath, "index.html"), type: "text/html", resource: "mainFrame" }],
	]);
	const assetsDirectory = join(assetsPath, "assets");
	const font = "inter-latin-wght-normal.woff2";
	const fonts = join(assetsDirectory, "fonts");
	if (
		packagedAssets(assetsDirectory).some((entry) => entry.name === "fonts" && entry.isDirectory()) &&
		packagedAssets(fonts).some((entry) => entry.name === font && entry.isFile())
	) {
		assets.set(`${MARKDOWN_DOCUMENT_ORIGIN}/assets/fonts/${font}`, {
			path: join(fonts, font),
			type: "font/woff2",
			resource: "font",
		});
	}
	for (const entry of packagedAssets(assetsDirectory)) {
		if (!entry.isFile() || !assetPattern.test(entry.name)) continue;
		assets.set(`${MARKDOWN_DOCUMENT_ORIGIN}/assets/${entry.name}`, {
			path: join(assetsDirectory, entry.name),
			type: entry.name.endsWith(".js") ? "text/javascript" : "text/css",
			resource: entry.name.endsWith(".js") ? "script" : "stylesheet",
		});
	}

	session.protocol.handle("app", async (request) => {
		const asset = assets.get(request.url);
		if (!asset || request.method !== "GET") return new Response(null, { status: 404 });
		try {
			const contents = await readFile(asset.path);
			return new Response(new Uint8Array(contents), {
				headers: {
					"Content-Type": asset.resource === "font" ? asset.type : `${asset.type}; charset=utf-8`,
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
					request.resourceType === asset.resource);
		callback({ cancel: !allowed });
	});
	function canCopy(
		contents: WebContents | null,
		permission: string,
		details: { isMainFrame: boolean; requestingUrl?: string },
	): boolean {
		return Boolean(
			allowCopy &&
				permission === "clipboard-sanitized-write" &&
				contents &&
				!contents.isDestroyed() &&
				getContents(contents.id) === contents &&
				contents.isFocused() &&
				details.isMainFrame &&
				details.requestingUrl === MARKDOWN_DOCUMENT_URL &&
				contents.mainFrame.url === MARKDOWN_DOCUMENT_URL,
		);
	}
	session.setPermissionCheckHandler(
		(contents, permission, origin, details) =>
			origin === MARKDOWN_DOCUMENT_ORIGIN && canCopy(contents, permission, details),
	);
	session.setPermissionRequestHandler((contents, permission, callback, details) =>
		callback(canCopy(contents, permission, details)),
	);
	session.setDevicePermissionHandler(() => false);
	session.setDisplayMediaRequestHandler((_request, callback) => callback({}));
	session.on("will-download", (event) => event.preventDefault());
	// Leave deny policies installed on this dedicated partition after revoking its sole protocol handler.
	return () => session.protocol.unhandle("app");
}
