import { App, Modal, Platform, setIcon } from "obsidian";
import type { EpubTocItem } from "./epub";

/** What the sheet needs from the reader — kept to plain data and one callback
 *  so this file never reaches into ReaderView. */
export interface ChapterJumperHost {
	bookTitle: string;
	toc: EpubTocItem[];
	/** Root → current entry, or empty when the position isn't under any entry. */
	activePath: EpubTocItem[];
	onJump: (href: string) => void;
}

/** A child list reads better as a number grid when every child is a bare,
 *  numbered leaf ("Chapter 12", "Psalm 119", "12"). Titled chapters
 *  ("Chapter 1: The Storm") stay a list, so no title is ever hidden. */
const GRID_MIN_CHILDREN = 4;
const TRAILING_NUMBER = /^(?:(?:chapter|chap\.?|ch\.?|psalms?|part|section|book|canto|letter)\s*)?(\d{1,4})\.?$/i;
/** Search results past this are cut, with a note — a one-letter query on a
 *  Bible would otherwise build a thousand rows on every keystroke. */
const MAX_RESULTS = 150;

export interface FlatEntry {
	item: EpubTocItem;
	ancestors: EpubTocItem[];
	/** Lowercased label path ("psalms chapter 119") for substring matching. */
	text: string;
	/** Every number in the label path, for exact numeric matching. */
	numbers: Set<string>;
	/** The entry's spine document (href without fragment). */
	file: string;
}

/** Index is built once per ToC array and reused for every open and keystroke. */
const indexCache = new WeakMap<EpubTocItem[], FlatEntry[]>();

export function buildIndex(toc: EpubTocItem[]): FlatEntry[] {
	const cached = indexCache.get(toc);
	if (cached) return cached;
	const out: FlatEntry[] = [];
	const walk = (items: EpubTocItem[], ancestors: EpubTocItem[]): void => {
		for (const item of items) {
			const text = [...ancestors, item].map((i) => i.label.trim()).join(" ").toLowerCase();
			out.push({ item, ancestors, text, numbers: new Set(text.match(/\d+/g) ?? []), file: hrefFile(item.href) });
			if (item.children.length > 0) walk(item.children, [...ancestors, item]);
		}
	};
	walk(toc, []);
	indexCache.set(toc, out);
	return out;
}

/** "ps119" → ["ps", "119"]; "John 3:16" → ["john", "3"] (verse dropped —
 *  entries stop at chapters). */
function tokenize(query: string): string[] {
	return query
		.toLowerCase()
		.replace(/(\d+):\d+/g, "$1")
		.replace(/([a-z])(\d)/g, "$1 $2")
		.replace(/(\d)([a-z])/g, "$1 $2")
		.split(/[\s,.;:›>·\-–—]+/)
		.filter(Boolean);
}

function matches(entry: FlatEntry, tokens: string[]): boolean {
	return tokens.every((t) => (/^\d+$/.test(t) ? entry.numbers.has(t) : entry.text.includes(t)));
}

function gridNumber(item: EpubTocItem): string | null {
	const m = TRAILING_NUMBER.exec(item.label.trim());
	return m ? m[1] : null;
}

/** Numbers for a grid, or null when the children don't qualify. */
function gridNumbers(children: EpubTocItem[]): string[] | null {
	if (children.length < GRID_MIN_CHILDREN) return null;
	const nums: string[] = [];
	for (const c of children) {
		if (c.children.length > 0) return null;
		const n = gridNumber(c);
		if (n === null) return null;
		nums.push(n);
	}
	return new Set(nums).size === nums.length ? nums : null;
}

function hrefFile(href: string): string {
	const i = href.indexOf("#");
	return i === -1 ? href : href.slice(0, i);
}

/** Compact label for the reader's chapter pill: "Psalms 119" rather than
 *  "Chapter 119", which says nothing on its own. */
export function shortChapterLabel(path: EpubTocItem[]): string {
	if (path.length === 0) return "";
	const leaf = path[path.length - 1];
	const label = leaf.label.trim() || "Untitled";
	const n = gridNumber(leaf);
	if (n !== null && path.length > 1) return `${path[path.length - 2].label.trim()} ${n}`;
	return label;
}

/** Full-screen chapter jumper. A bottom sheet on a phone, a centred dialog on
 *  iPad and desktop. Built as an Obsidian Modal on purpose: it sits above the
 *  mobile navbar and outside `.tmr-root`, so opening it changes nothing about
 *  the reader's layout (no repagination, no chrome juggling), and Escape /
 *  the back gesture close it through Obsidian's own modal stack. */
export class ChapterJumperModal extends Modal {
	private expanded = new Set<EpubTocItem>();
	private activeSet: Set<EpubTocItem>;
	private activeItem: EpubTocItem | null;
	private listEl!: HTMLElement;
	private inputEl!: HTMLInputElement;
	private clearBtn!: HTMLElement;
	private firstResult: EpubTocItem | null = null;
	private rafId = 0;
	isOpen = false;

	constructor(app: App, private host: ChapterJumperHost) {
		super(app);
		this.activeSet = new Set(host.activePath);
		this.activeItem = host.activePath[host.activePath.length - 1] ?? null;
		// The current chapter's branch starts open so the highlight is on screen.
		for (const a of host.activePath) if (a.children.length > 0) this.expanded.add(a);
	}

	onOpen(): void {
		this.isOpen = true;
		const { modalEl, contentEl } = this;
		modalEl.addClass("tmr-jumper");
		modalEl.toggleClass("tmr-jumper-phone", Platform.isPhone);
		this.containerEl.addClass("tmr-jumper-container");
		contentEl.empty();

		const header = contentEl.createDiv({ cls: "tmr-jumper-header" });
		const titles = header.createDiv({ cls: "tmr-jumper-titles" });
		titles.createDiv({ cls: "tmr-jumper-title", text: "Chapters" });
		titles.createDiv({ cls: "tmr-jumper-subtitle", text: this.host.bookTitle });
		const close = header.createEl("button", { cls: "tmr-jumper-close", attr: { "aria-label": "Close" } });
		setIcon(close, "x");
		close.addEventListener("click", () => this.close());

		const searchWrap = contentEl.createDiv({ cls: "tmr-jumper-search" });
		const searchIcon = searchWrap.createSpan({ cls: "tmr-jumper-search-icon" });
		setIcon(searchIcon, "search");
		this.inputEl = searchWrap.createEl("input", {
			cls: "tmr-jumper-input",
			attr: {
				type: "search",
				placeholder: "Filter chapters",
				enterkeyhint: "go",
				autocomplete: "off",
				autocorrect: "off",
				autocapitalize: "off",
				spellcheck: "false",
				"aria-label": "Filter chapters",
			},
		});
		this.clearBtn = searchWrap.createEl("button", { cls: "tmr-jumper-clear tmr-hidden", attr: { "aria-label": "Clear filter" } });
		setIcon(this.clearBtn, "x-circle");
		this.clearBtn.addEventListener("click", () => {
			this.inputEl.value = "";
			this.render();
			this.inputEl.focus();
		});
		this.inputEl.addEventListener("input", () => {
			cancelAnimationFrame(this.rafId);
			this.rafId = requestAnimationFrame(() => this.render());
		});
		this.inputEl.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && this.firstResult) {
				e.preventDefault();
				this.jump(this.firstResult.href);
			}
		});

		this.listEl = contentEl.createDiv({ cls: "tmr-jumper-list" });
		this.render();

		// Phone: no keyboard until asked for — it would cover half the sheet,
		// and most jumps are two taps on the list. Desktop: type straight away.
		// Deferred: Modal.open() moves focus itself after onOpen returns.
		window.setTimeout(() => {
			if (!this.isOpen) return;
			if (Platform.isMobile) (document.activeElement as HTMLElement | null)?.blur();
			else this.inputEl.focus();
		}, 0);

		requestAnimationFrame(() => this.scrollActiveIntoView());
	}

	onClose(): void {
		this.isOpen = false;
		cancelAnimationFrame(this.rafId);
		this.contentEl.empty();
	}

	private jump(href: string): void {
		this.close();
		this.host.onJump(href);
	}

	private scrollActiveIntoView(): void {
		const el = this.listEl.querySelector<HTMLElement>(".tmr-jumper-active");
		if (!el) return;
		// Instant, not smooth: on a Bible the target can be a thousand rows down.
		const listRect = this.listEl.getBoundingClientRect();
		const elRect = el.getBoundingClientRect();
		this.listEl.scrollTop += elRect.top - listRect.top - (listRect.height - elRect.height) / 2;
	}

	private render(): void {
		const query = this.inputEl.value.trim();
		this.clearBtn.toggleClass("tmr-hidden", query === "");
		this.listEl.empty();
		this.firstResult = null;
		if (query === "") {
			this.listEl.removeClass("tmr-jumper-filtering");
			if (this.host.toc.length === 0) {
				this.listEl.createDiv({ cls: "tmr-jumper-empty", text: "This book has no table of contents." });
				return;
			}
			this.renderLevel(this.host.toc, this.listEl, 0);
			return;
		}
		this.listEl.addClass("tmr-jumper-filtering");
		this.renderResults(tokenize(query));
	}

	/** Matches are shown at the highest level that matches whole: "psalms"
	 *  gives the Psalms entry (with its grid), not 150 chapter rows, while
	 *  "psalm 119" gives that one chapter. */
	private renderResults(tokens: string[]): void {
		if (tokens.length === 0) return;
		const index = buildIndex(this.host.toc);
		const hits: FlatEntry[] = [];
		let skipUnder: EpubTocItem | null = null;
		let skipDepth = -1;
		let truncated = false;
		for (const entry of index) {
			if (skipUnder) {
				if (entry.ancestors.length > skipDepth && entry.ancestors[skipDepth] === skipUnder) continue;
				skipUnder = null;
			}
			if (!matches(entry, tokens)) continue;
			if (hits.length >= MAX_RESULTS) { truncated = true; break; }
			hits.push(entry);
			if (entry.item.children.length > 0) { skipUnder = entry.item; skipDepth = entry.ancestors.length; }
		}
		if (hits.length === 0) {
			this.listEl.createDiv({ cls: "tmr-jumper-empty", text: "No matching chapters." });
			return;
		}
		const autoExpand = hits.length <= 3;
		for (const hit of hits) {
			if (autoExpand && hit.item.children.length > 0) this.expanded.add(hit.item);
			const crumb = hit.ancestors.map((a) => a.label.trim()).join(" › ");
			this.renderNode(hit.item, this.listEl, 0, crumb);
		}
		this.firstResult = hits[0].item;
		if (truncated) {
			this.listEl.createDiv({ cls: "tmr-jumper-empty", text: `Showing the first ${MAX_RESULTS} matches — keep typing to narrow it down.` });
		}
	}

	private renderLevel(items: EpubTocItem[], container: HTMLElement, depth: number): void {
		const nums = gridNumbers(items);
		if (nums) {
			this.renderGrid(items, nums, container);
			return;
		}
		for (const item of items) this.renderNode(item, container, depth, "");
	}

	private renderNode(item: EpubTocItem, container: HTMLElement, depth: number, crumb: string): void {
		const hasKids = item.children.length > 0;
		const node = container.createDiv({ cls: "tmr-jumper-node" });
		const row = node.createEl("button", { cls: "tmr-jumper-row" });
		row.style.setProperty("--tmr-jumper-depth", String(depth));
		if (this.activeSet.has(item)) row.addClass(item === this.activeItem ? "tmr-jumper-active" : "tmr-jumper-in-path");
		const text = row.createSpan({ cls: "tmr-jumper-row-text" });
		if (crumb) text.createSpan({ cls: "tmr-jumper-crumb", text: crumb });
		text.createSpan({ cls: "tmr-jumper-label", text: item.label.trim() || "Untitled" });

		if (!hasKids) {
			row.addEventListener("click", () => this.jump(item.href));
			return;
		}
		// A parent row expands rather than jumps — on a phone the whole row is
		// the target, and "show me Psalms' chapters" is the common intent.
		// Its own start is still one tap away inside (see `renderChildren`).
		row.addClass("tmr-jumper-parent");
		row.createSpan({ cls: "tmr-jumper-count", text: String(item.children.length) });
		const chev = row.createSpan({ cls: "tmr-jumper-chevron" });
		setIcon(chev, "chevron-right");
		const open = this.expanded.has(item);
		row.toggleClass("tmr-jumper-open", open);
		row.setAttr("aria-expanded", String(open));
		const kids = node.createDiv({ cls: "tmr-jumper-children" });
		if (open) this.renderChildren(item, kids, depth + 1);
		row.addEventListener("click", () => {
			const nowOpen = !this.expanded.has(item);
			if (nowOpen) this.expanded.add(item);
			else this.expanded.delete(item);
			row.toggleClass("tmr-jumper-open", nowOpen);
			row.setAttr("aria-expanded", String(nowOpen));
			kids.empty();
			if (nowOpen) {
				this.renderChildren(item, kids, depth + 1);
				// Bring a just-opened grid into view when it opened off the bottom.
				const listRect = this.listEl.getBoundingClientRect();
				const kidsRect = kids.getBoundingClientRect();
				if (kidsRect.bottom > listRect.bottom) {
					this.listEl.scrollTop += Math.min(kidsRect.bottom - listRect.bottom + 12, row.getBoundingClientRect().top - listRect.top);
				}
			}
		});
	}

	private renderChildren(item: EpubTocItem, container: HTMLElement, depth: number): void {
		const first = item.children[0];
		const nums = gridNumbers(item.children);
		// "Start of X" is noise when the first chapter begins where X does
		// (a Bible book and its chapter 1); otherwise it's the only way to the
		// part title, epigraph or intro that precedes the first child.
		const startIsFirst = !!first && hrefFile(first.href) === hrefFile(item.href) && !item.href.includes("#")
			&& (nums !== null || gridNumber(first) !== null);
		if (!startIsFirst) {
			const start = container.createEl("button", { cls: "tmr-jumper-start" });
			start.style.setProperty("--tmr-jumper-depth", String(depth));
			start.setText(`Start of ${item.label.trim() || "section"}`);
			start.addEventListener("click", () => this.jump(item.href));
		}
		this.renderLevel(item.children, container, depth);
	}

	private renderGrid(items: EpubTocItem[], nums: string[], container: HTMLElement): void {
		const grid = container.createDiv({ cls: "tmr-jumper-grid" });
		items.forEach((item, i) => {
			const cell = grid.createEl("button", { cls: "tmr-jumper-cell", text: nums[i] });
			cell.setAttr("aria-label", item.label.trim());
			cell.title = item.label.trim();
			if (item === this.activeItem) cell.addClass("tmr-jumper-active");
			cell.addEventListener("click", () => this.jump(item.href));
		});
	}
}
