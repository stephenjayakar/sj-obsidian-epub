/** Bundle gloss.ts with a stubbed `obsidian` module so Node can import it. */
import { build } from "esbuild";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const obsidianStub = {
	name: "obsidian-stub",
	setup(b) {
		b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
		b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
			contents: `
				export class App {} export class Component {} export class TFile {}
				export class AbstractInputSuggest {}
				export const Platform = { isMobile: false };
				export const prepareFuzzySearch = () => () => null;
				export const sanitizeHTMLToDom = () => null;
				export const setIcon = () => {};`,
			loader: "js",
		}));
	},
};

const out = await build({
	entryPoints: [resolve(root, "gloss.ts")],
	bundle: true, write: false, format: "esm", platform: "node",
	plugins: [obsidianStub], logLevel: "silent",
});
export const gloss = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));

