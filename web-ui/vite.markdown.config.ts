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
		rolldownOptions: {
			output: {
				codeSplitting: {
					groups: [
						// Claim shared dependencies before their consumers' groups capture them.
						{ name: "react", test: /[\\/]node_modules[\\/](?:react|react-dom)[\\/]/, priority: 1 },
						{ name: "editor-parsers", test: /[\\/]node_modules[\\/]@lezer[\\/]/, priority: 1 },
						{ name: "codemirror", test: /[\\/]node_modules[\\/]@codemirror[\\/]/ },
						// Keep Prism with the entry: its grammars rely on the core initializing first.
						{ name: "markdown-preview", test: /[\\/]node_modules[\\/](?:react-markdown|remark-gfm)[\\/]/ },
					],
				},
			},
		},
	},
});
