import { repoRoot } from "../desktop/scripts/paths.mjs";
import { buildDesktopCheckout } from "./dependency-workflow.mjs";

if (process.argv.length !== 2) {
	throw new Error("Use npm run desktop:build to build only, or npm run link to build and install.");
}
await buildDesktopCheckout(repoRoot);
