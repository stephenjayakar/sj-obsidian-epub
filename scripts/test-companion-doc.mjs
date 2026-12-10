/**
 * Companion-doc format tests: parse, insert, edit, delete, and the ≤ 1.0.11 →
 * open/chapter-grouped migration. Bundles gloss.ts with a stubbed `obsidian`
 * module and runs it in plain Node — no Obsidian needed.
 *
 *   npm test                       # built-in fixtures
 *   npm test -- <doc.md> [...]     # also check real companion docs (read-only)
 */
import { readFileSync } from "fs";
import assert from "assert/strict";
import { gloss } from "./load-gloss.mjs";

const g = gloss;

let passed = 0;
const test = (name, fn) => {
	try { fn(); passed++; console.log(`ok   ${name}`); }
	catch (e) { console.log(`FAIL ${name}\n${e.stack}`); process.exitCode = 1; }
};

/** The fields that make a highlight the same highlight. */
const essence = (h) => ({
	mode: h.mode, para: h.paraIdHint, endPara: h.endParaIdHint, s: h.startChar, e: h.endChar,
	prefix: h.prefix, pdfPage: h.pdfPage, pdfSel: h.pdfSel?.join(","),
	quote: h.quote, userText: h.userText, turns: JSON.stringify(h.turns), ai: h.aiState,
});
const sortKey = (h) => [h.pdfPage ?? -1, ...(h.paraIdHint.match(/\d+/g) ?? []).map(Number), h.startChar];
const cmp = (a, b) => { const x = sortKey(a), y = sortKey(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? -1) - (y[i] ?? -1); if (d) return d; } return 0; };
const sameSet = (a, b) => assert.deepEqual([...a].sort(cmp).map(essence), [...b].sort(cmp).map(essence));

const FM = `---\ntitle: "Book"\nsource: "[[Library/EPUBs/Book.epub]]"\ntags: [annotations, third-mind-reader]\ncreated: 2026-01-01T00:00:00.000Z\n---\n\n# Book — Annotations\n`;
const anchor = (s, p, a, b, pre = "x") => `<!-- tmr-anchor spine:${s} para:s${s}-p${p} chars:${a},${b} prefix:"${pre}" -->`;

const LEGACY = FM + `
> [!emphasise]- Second para quote · Chapter Two · ¶4
> ${anchor(2, 4, 0, 18)}
> > Second para quote
>
> my note on two

^blk-2

> [!emphasise]- First quote · Chapter One · ¶1
> ${anchor(1, 1, 5, 16)}
> > First quote

> [!explain]- Why this? · Chapter One · ¶7
> ${anchor(1, 7, 0, 9)}
> > Why this?
> User: what does it mean
> AI: it means a thing
>
> on two lines

My own thoughts between callouts.

> [!emphasise]- Later in one · Chapter One · ¶9
> ${anchor(1, 9, 0, 11)}
> > Later in one
>
> note

> [!bookmark]- Page opening text · Chapter Three · ¶0
> <!-- tmr-anchor spine:3 para:s3-p0 prefix:"Page" -->
> > Page opening text

# Book club
* someone said something
`;

test("parser reads legacy collapsed callouts", () => {
	const hs = g.parseSavedHighlights(LEGACY);
	assert.equal(hs.length, 5);
	assert.equal(hs[2].turns.length, 2);
	assert.equal(hs[4].mode, "bookmark");
});

test("legacy doc is flagged for migration, migrated doc is not", () => {
	assert.equal(g.needsCompanionMigration(LEGACY), true);
	assert.equal(g.needsCompanionMigration(g.migrateCompanionDoc(LEGACY)), false);
});

test("migration keeps every highlight identical", () => {
	sameSet(g.parseSavedHighlights(LEGACY), g.parseSavedHighlights(g.migrateCompanionDoc(LEGACY)));
});

test("migration: open headers, chapter headings, order, free text untouched", () => {
	const m = g.migrateCompanionDoc(LEGACY);
	assert.ok(!/\]-/.test(m), "no fold markers remain");
	assert.match(m, /^> \[!emphasise\] ¶1$/m);
	assert.match(m, /^> \[!bookmark\] ¶0$/m);
	// First run sorted: One ¶1, One ¶7 before Two ¶4.
	const order = [...m.matchAll(/^(## .*|> \[!\w+\] ¶\d+|My own thoughts.*|# Book club)$/gm)].map((x) => x[1]);
	assert.deepEqual(order, [
		"## Chapter One", "> [!emphasise] ¶1", "> [!explain] ¶7",
		"## Chapter Two", "> [!emphasise] ¶4",
		"My own thoughts between callouts.",
		// Run 2: Chapter One again, then Chapter Three. Free text separates runs.
		"## Chapter One", "> [!emphasise] ¶9",
		"## Chapter Three", "> [!bookmark] ¶0",
		"# Book club",
	]);
	// Block id still directly follows its callout.
	assert.match(m, /> my note on two\n\n\^blk-2\n/);
	assert.ok(m.startsWith(FM));
});

test("migration is idempotent", () => {
	const m = g.migrateCompanionDoc(LEGACY);
	assert.equal(g.migrateCompanionDoc(m), m);
});

test("migration of a PDF doc groups by page", () => {
	const pdf = FM + `
> [!emphasise]- winds down · p.2
> <!-- tmr-anchor pdfPage:2 pdfSel:4,13,4,23 prefix:"winds%20down" -->
> > winds down
> — [[emacs-bare-metal.pdf#page=2&selection=4,13,4,23|p.2]]
>
> left off here
`;
	const m = g.migrateCompanionDoc(pdf);
	assert.match(m, /## Page 2\n\n> \[!emphasise\] p\.2\n/);
	sameSet(g.parseSavedHighlights(pdf), g.parseSavedHighlights(m));
	assert.match(m, /^> — \[\[emacs-bare-metal\.pdf#page=2/m);
});

const callout = (mode, s, p, a, b, quote, note = "") => g.buildCallout({
	modeId: mode, header: `¶${p}`, anchor: anchor(s, p, a, b), quote, userText: note,
});

test("buildCallout writes an open header", () => {
	const c = callout("emphasise", 1, 3, 0, 5, "hello", "note");
	assert.equal(c.split("\n")[0], "> [!emphasise] ¶3");
	assert.ok(!c.includes("]-"));
});

test("insert: new chapter heading, ordering inside and across chapters", () => {
	let doc = FM;
	doc = g.insertCallout(doc, callout("emphasise", 2, 5, 0, 3, "c2p5"), "Chapter Two");
	doc = g.insertCallout(doc, callout("emphasise", 1, 9, 0, 3, "c1p9"), "Chapter One");
	doc = g.insertCallout(doc, callout("emphasise", 1, 2, 0, 3, "c1p2", "a note"), "Chapter One");
	doc = g.insertCallout(doc, callout("emphasise", 2, 1, 0, 3, "c2p1"), "Chapter Two");
	doc = g.insertCallout(doc, callout("emphasise", 3, 0, 0, 3, "c3p0"), "Chapter Three");
	const order = [...doc.matchAll(/^(## .*|> > .*)$/gm)].map((x) => x[1]);
	assert.deepEqual(order, [
		"## Chapter One", "> > c1p2", "> > c1p9",
		"## Chapter Two", "> > c2p1", "> > c2p5",
		"## Chapter Three", "> > c3p0",
	]);
	assert.equal(g.parseSavedHighlights(doc).length, 5);
	assert.ok(!/\n\n\n/.test(doc), "no double blank lines");
	assert.ok(doc.endsWith("\n") && !doc.endsWith("\n\n"));
});

test("insert into a migrated doc lands before the reader's trailing notes", () => {
	let doc = g.migrateCompanionDoc(LEGACY);
	doc = g.insertCallout(doc, callout("emphasise", 3, 4, 0, 3, "c3p4 new"), "Chapter Three");
	const idxNew = doc.indexOf("> > c3p4 new");
	assert.ok(idxNew > doc.indexOf("> > Page opening text"));
	assert.ok(idxNew < doc.indexOf("# Book club"));
	doc = g.insertCallout(doc, callout("emphasise", 4, 0, 0, 3, "c4 new"), "Chapter Four");
	assert.ok(doc.indexOf("## Chapter Four") < doc.indexOf("# Book club"));
	assert.ok(doc.indexOf("## Chapter Four") > idxNew);
	// Same paragraph, later char offset → after the existing ¶9 entry.
	doc = g.insertCallout(doc, callout("emphasise", 1, 9, 20, 30, "after nine"), "Chapter One");
	assert.ok(doc.indexOf("> > after nine") > doc.indexOf("> > Later in one"));
	assert.equal(g.parseSavedHighlights(doc).length, 8);
});

test("insert never separates a callout from its block id", () => {
	let doc = g.migrateCompanionDoc(LEGACY);
	doc = g.insertCallout(doc, callout("emphasise", 2, 4, 30, 40, "right after two"), "Chapter Two");
	assert.match(doc, /> my note on two\n\n\^blk-2\n\n> \[!emphasise\] ¶4\n/);
});

test("edit note round-trip (rewriteCalloutBody / mode change) on new format", () => {
	let doc = g.migrateCompanionDoc(LEGACY);
	const hs = g.parseSavedHighlights(doc);
	const exp = hs.find((h) => h.mode === "explain");
	exp.turns.push({ role: "user", content: "follow up" });
	doc = g.rewriteCalloutBody(doc, exp);
	const again = g.parseSavedHighlights(doc).find((h) => h.mode === "explain");
	assert.equal(again.turns.length, 3);
	const em = g.parseSavedHighlights(doc).find((h) => h.quote === "First quote");
	em.mode = "exclaim";
	doc = g.rewriteCalloutMode(doc, em);
	assert.match(doc, /^> \[!exclaim\] ¶1$/m);
	assert.equal(g.parseSavedHighlights(doc).length, 5);
});

test("delete removes callout, block id, and an emptied chapter heading", () => {
	let doc = g.migrateCompanionDoc(LEGACY);
	const two = g.parseSavedHighlights(doc).find((h) => h.quote === "Second para quote");
	doc = g.removeCallout(doc, two);
	assert.ok(doc.includes("## Chapter Two"), "heading kept: the reader's note still sits under it");
	assert.ok(!doc.includes("^blk-2"));
	assert.ok(doc.includes("My own thoughts between callouts."));
	const bm = g.parseSavedHighlights(doc).find((h) => h.mode === "bookmark");
	doc = g.removeCallout(doc, bm);
	assert.ok(!doc.includes("## Chapter Three"), "emptied chapter heading dropped");
	assert.ok(doc.includes("# Book club"));
	const one = g.parseSavedHighlights(doc).find((h) => h.quote === "First quote");
	doc = g.removeCallout(doc, one);
	assert.ok(doc.includes("## Chapter One"), "heading kept while entries remain");
	assert.equal(g.parseSavedHighlights(doc).length, 2);
	assert.ok(!/\n\n\n/.test(doc));
});

test("old-plugin append into a migrated doc gets re-migrated cleanly", () => {
	let doc = g.migrateCompanionDoc(LEGACY);
	doc = doc + `\n> [!emphasise]- Late add · Chapter Three · ¶6\n> ${anchor(3, 6, 0, 8)}\n> > Late add\n`;
	assert.equal(g.needsCompanionMigration(doc), true);
	const m = g.migrateCompanionDoc(doc);
	assert.match(m, /^> \[!emphasise\] ¶6$/m);
	assert.equal(g.parseSavedHighlights(m).length, 6);
	assert.equal(g.migrateCompanionDoc(m), m);
});

// Real docs (read-only): migration must keep every highlight and every
// non-callout line.
for (const file of process.argv.slice(2)) {
	test(`real doc: ${file.split("/").pop()}`, () => {
		const src = readFileSync(file, "utf8");
		const m = g.migrateCompanionDoc(src);
		sameSet(g.parseSavedHighlights(src), g.parseSavedHighlights(m));
		assert.equal(g.needsCompanionMigration(m), false);
		assert.equal(g.migrateCompanionDoc(m), m);
		const prose = (d) => d.split("\n").filter((l) => l.trim() && !/^>/.test(l) && !/^## /.test(l));
		assert.deepEqual(prose(m).sort(), prose(src).sort());
	});
}

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
