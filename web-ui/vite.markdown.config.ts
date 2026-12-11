import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	root: resolve(import.meta.dirname, "markdown-editor"),
	base: "./",
	publicDir: false,
	plugins: [tailwindcss(), react()],
	resolve: { alias: { "@": resolve(import.meta.dirname, "src") } },
	build: {
		outDir: resolve(import.meta.dirname, "../desktop/dist/markdown"),
		emptyOutDir: true,
		modulePreload: false,
	},
});
