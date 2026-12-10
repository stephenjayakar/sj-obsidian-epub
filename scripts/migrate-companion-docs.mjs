/**
 * Rewrite ≤ 1.0.11 companion docs (collapsed `> [!mode]-` callouts) into the
 * open, chapter-grouped layout — the same `migrateCompanionDoc` the plugin
 * runs on load. Dry run by default; prints a summary per file.
 *
 *   node scripts/migrate-companion-docs.mjs <doc.md> [...] [--write]
 */
import { readFileSync, writeFileSync } from "fs";
import { gloss } from "./load-gloss.mjs";

const write = process.argv.includes("--write");
for (const file of process.argv.slice(2).filter((a) => a !== "--write")) {
	const src = readFileSync(file, "utf8");
	if (!gloss.needsCompanionMigration(src)) { console.log(`skip ${file} (already migrated)`); continue; }
	const out = gloss.migrateCompanionDoc(src);
	const before = gloss.parseSavedHighlights(src).length;
	const after = gloss.parseSavedHighlights(out).length;
	if (before !== after) throw new Error(`${file}: ${before} highlights before, ${after} after`);
	const headings = (out.match(/^## .*$/gm) ?? []).length;
	console.log(`${write ? "wrote" : "would write"} ${file}: ${after} highlights, ${headings} chapter headings`);
	if (write) writeFileSync(file, out);
}
