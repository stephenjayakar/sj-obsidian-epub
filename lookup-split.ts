/**
 * macOS Look Up (force click / three-finger tap) for text in the paginated reader.
 *
 * Why this exists: Chromium resolves a Look Up gesture in the renderer
 * (SubstringUtil::AttributedWordAtPoint → Editor::RangeForPoint), and accepts
 * the character under the pointer only if its caret rect contains the point.
 * For text in the *continuation* of a block that CSS multicol has split across
 * columns, LayoutNG computes that caret rect relative to the continuation
 * fragment but maps it to the page through the block's first fragment, so the
 * rect lands in the previous column and the lookup silently finds nothing.
 * In a paginated reader that is the top of almost every page, and in books
 * whose chapters are one giant block it is nearly every word.
 *
 * The fix is to make the text under the pointer start a block of its own at
 * the column boundary, so its block's first fragment *is* the column it is in.
 * `splitBlockAtFragment` moves everything from the first character of the
 * hovered column onward into a `display: block` wrapper (splitting inline
 * ancestors as needed — a block inside an inline doesn't help, the inline
 * formatting context stays fragmented). The line break already falls there,
 * so nothing moves on screen: text-indent is zeroed on the wrapper, and a
 * justified paragraph keeps its pre-break line justified via
 * `text-align-last`. `textContent` is unchanged, so offsets, highlights and
 * search are unaffected.
 *
 * Only one block is split at a time, only while the pointer rests on a
 * continuation column, and only on macOS desktop; everything is undone with
 * `clearLookupSplits` before any relayout.
 */

export const LOOKUP_WRAP_CLASS = "tmr-lookup-split";
const CLONE_ATTR = "data-tmr-split-clone";
/** On the split block while its pre-break line needs `text-align-last: justify`. */
const JUSTIFY_LAST_CLASS = "tmr-lookup-split-justify";

/** Displays whose box hosts an inline formatting context we can split. */
const BLOCK_DISPLAYS = new Set(["block", "list-item", "flow-root"]);

export interface FragmentHit {
	block: HTMLElement;
	/** Index of the hovered fragment in `block.getClientRects()`; always ≥ 1. */
	fragment: number;
}

/** The block under (x, y) inside `root`, when the point is in one of its
 *  continuation fragments (any column but the block's first). */
export function continuationAt(root: HTMLElement, x: number, y: number): FragmentHit | null {
	const doc = root.ownerDocument;
	let el = doc.elementFromPoint(x, y);
	if (!el || !root.contains(el) || el === root) return null;
	const view = doc.defaultView;
	if (!view) return null;
	while (el && el !== root) {
		if (el instanceof HTMLElement && BLOCK_DISPLAYS.has(view.getComputedStyle(el).display)) break;
		el = el.parentElement;
	}
	if (!(el instanceof HTMLElement) || el === root) return null;
	// Our own wrapper: report the block it belongs to.
	if (el.classList.contains(LOOKUP_WRAP_CLASS) && el.parentElement) el = el.parentElement;
	const block = el as HTMLElement;
	// Only a block that holds inline content directly — not a section wrapper
	// whose children are paragraphs (the pointer is in a gap between them).
	for (const child of Array.from(block.children)) {
		if (child.classList.contains(LOOKUP_WRAP_CLASS)) continue;
		const display = view.getComputedStyle(child).display;
		if (display !== "inline" && display !== "none") return null;
	}
	const rects = block.getClientRects();
	if (rects.length < 2) return null;
	for (let i = 1; i < rects.length; i++) {
		const r = rects[i];
		if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1) {
			return { block, fragment: i };
		}
	}
	return null;
}

interface TextIndex {
	nodes: Text[];
	/** starts[i] = global offset of nodes[i]'s first character. */
	starts: number[];
	text: string;
}

function indexText(block: HTMLElement): TextIndex {
	const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT);
	const nodes: Text[] = [];
	const starts: number[] = [];
	let text = "";
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		nodes.push(n as Text);
		starts.push(text.length);
		text += (n as Text).data;
	}
	return { nodes, starts, text };
}

function locate(index: TextIndex, offset: number): { node: Text; offset: number } | null {
	let lo = 0;
	let hi = index.nodes.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (index.starts[mid] <= offset) lo = mid;
		else hi = mid - 1;
	}
	const node = index.nodes[lo];
	if (!node) return null;
	return { node, offset: offset - index.starts[lo] };
}

/** Which of `frags` the character at `offset` is drawn in, or -1 when it
 *  draws nothing (collapsed white space). */
function fragmentOfChar(index: TextIndex, offset: number, frags: DOMRectList, range: Range): number {
	const at = locate(index, offset);
	if (!at || at.offset >= at.node.length) return -1;
	range.setStart(at.node, at.offset);
	range.setEnd(at.node, at.offset + 1);
	const rects = range.getClientRects();
	const r = rects[rects.length - 1];
	if (!r || (r.width === 0 && r.height === 0)) return -1;
	const cx = r.left + r.width / 2;
	const cy = r.top + r.height / 2;
	for (let i = 0; i < frags.length; i++) {
		const f = frags[i];
		if (cx >= f.left - 1 && cx <= f.right + 1 && cy >= f.top - 1 && cy <= f.bottom + 1) return i;
	}
	return -1;
}

/** Global offset of the first character drawn in fragment `k` or later. */
function firstOffsetInFragment(index: TextIndex, frags: DOMRectList, k: number, range: Range): number {
	const total = index.text.length;
	// Fragment of the first drawn character at or after `o` (scanning a little
	// past collapsed white space), or `frags.length` past the end.
	const probe = (o: number): number => {
		for (let i = o; i < total && i < o + 16; i++) {
			const f = fragmentOfChar(index, i, frags, range);
			if (f >= 0) return f;
		}
		return frags.length;
	};
	let lo = 0;
	let hi = total;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (probe(mid) >= k) hi = mid;
		else lo = mid + 1;
	}
	// The search lands on the first offset whose next *drawn* character is in
	// fragment k: step over the white space that hangs at the end of the
	// previous line (drawn in fragment k - 1, or not at all).
	for (let steps = 0; lo < total && steps < 16 && fragmentOfChar(index, lo, frags, range) < k; steps++) lo++;
	// A collapsible space at the break can report a zero-width rect at the
	// start of the next line; it belongs to the line before either way.
	while (lo < total && /[ \t\n\r\f]/.test(index.text[lo])) lo++;
	return lo;
}

/** Is the boundary before `offset` a place the line already breaks without a
 *  hyphen the split would erase? */
function breaksCleanlyBefore(index: TextIndex, offset: number): boolean {
	const prev = index.text[offset - 1];
	if (prev === undefined) return false;
	if (/[\s\u00a0\u2010-\u2015\-/]/.test(prev)) return true;
	// Knuth-Plass sets its breaks as `.tmr-kp-br` spans (generated newline);
	// `.tmr-kp-hy` is a hyphenated break inside a word — not clean.
	const at = locate(index, offset);
	if (!at || at.offset !== 0) return false;
	let n: Node | null = at.node;
	while (n && !n.previousSibling && n.parentNode) n = n.parentNode;
	const before = n?.previousSibling;
	return before instanceof HTMLElement && before.classList.contains("tmr-kp-br") && !before.classList.contains("tmr-kp-hy");
}

/** Character offset of a DOM point from the start of `block`, or null when
 *  the point is outside it. Counts exactly what a text walk does. */
function pointOffset(block: HTMLElement, node: Node, offset: number): number | null {
	if (node !== block && !block.contains(node)) return null;
	const r = block.ownerDocument.createRange();
	r.setStart(block, 0);
	r.setEnd(node, offset);
	return r.toString().length;
}

/** The DOM point `offset` characters into `block`. At a seam between text
 *  nodes (an inline tag, a `<br>`) `forward` picks the start of the next node
 *  rather than the end of the previous one — right for a range start. */
function offsetPoint(block: HTMLElement, offset: number, forward: boolean): { node: Node; offset: number } {
	const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT);
	let remaining = offset;
	let last: Text | null = null;
	for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
		if (remaining < n.length || (remaining === n.length && !forward)) return { node: n, offset: remaining };
		remaining -= n.length;
		last = n;
	}
	return last ? { node: last, offset: last.length } : { node: block, offset: 0 };
}

/** Run a DOM rearrangement of `block` without disturbing live ranges into it
 *  (the selection, a stored gloss range): moving a node drops any boundary
 *  inside it to the parent, so record them as text offsets and put them back. */
function preservingRanges(block: HTMLElement, keep: readonly Range[], mutate: () => void): void {
	const saved = keep.map((r) => ({
		r,
		start: pointOffset(block, r.startContainer, r.startOffset),
		end: pointOffset(block, r.endContainer, r.endOffset),
	}));
	mutate();
	for (const { r, start, end } of saved) {
		try {
			// A caret keeps one side for both ends, or it would un-collapse.
			const collapsed = start !== null && start === end;
			if (start !== null) {
				const p = offsetPoint(block, start, true);
				r.setStart(p.node, p.offset);
			}
			if (end !== null && !collapsed) {
				const p = offsetPoint(block, end, false);
				r.setEnd(p.node, p.offset);
			} else if (collapsed) {
				r.collapse(true);
			}
		} catch {
			// A range we can't restore is no worse off than the move left it.
		}
	}
}

/**
 * Split `block` so the text of its fragment `k` onward lives in a block-level
 * wrapper of its own. Returns false (leaving the DOM untouched) when the
 * boundary can't be split without a visible change.
 */
export function splitBlockAtFragment(block: HTMLElement, k: number, keep: readonly Range[] = []): boolean {
	if (block.querySelector(`:scope > .${LOOKUP_WRAP_CLASS}`)) return false;
	const frags = block.getClientRects();
	if (k < 1 || k >= frags.length) return false;
	const index = indexText(block);
	if (index.text.length === 0) return false;
	const range = block.ownerDocument.createRange();
	const offset = firstOffsetInFragment(index, frags, k, range);
	range.detach();
	if (offset <= 0 || offset >= index.text.length) return false;
	if (!breaksCleanlyBefore(index, offset)) return false;
	const at = locate(index, offset);
	if (!at) return false;
	// Anything that isn't plain inline content between the text and the block
	// (a nested block, an inline-block, a float) — leave it alone.
	const view = block.ownerDocument.defaultView;
	for (let p = at.node.parentElement; p && p !== block; p = p.parentElement) {
		if (!view || view.getComputedStyle(p).display !== "inline") return false;
	}

	const cs = view?.getComputedStyle(block);
	const justified = !!cs && cs.textAlign === "justify" && !block.classList.contains("tmr-kp");
	const alignLast = cs?.textAlignLast ?? "";

	preservingRanges(block, keep, () => {
		// Split the text node, then each inline ancestor, so the right-hand
		// side starts with a direct child of the block. (The ancestors were all
		// checked to be inline elements inside `block`, so this reaches it.)
		let cur: Node = at.offset > 0 ? at.node.splitText(at.offset) : at.node;
		while (cur.parentNode && cur.parentNode !== block) {
			const parent = cur.parentNode as HTMLElement;
			if (cur === parent.firstChild) {
				cur = parent;
				continue;
			}
			const clone = parent.cloneNode(false) as HTMLElement;
			clone.removeAttribute("id");
			clone.setAttribute(CLONE_ATTR, "");
			moveFrom(cur, clone);
			parent.after(clone);
			cur = clone;
		}

		const wrap = block.ownerDocument.createElement("span");
		// display: block, and no margin, padding, border or indent of its own
		// (styles.css, all !important so no book stylesheet can add one).
		wrap.className = LOOKUP_WRAP_CLASS;
		// The pre-break line becomes the last line of the part before the
		// wrapper; keep it justified when the paragraph is. The wrapper keeps
		// the original last-line alignment for the paragraph's real last line.
		if (justified) {
			wrap.style.setProperty("text-align-last", alignLast);
			block.classList.add(JUSTIFY_LAST_CLASS);
		}
		block.insertBefore(wrap, cur);
		moveFrom(cur, wrap);
	});
	return true;
}

/** Move `first` and every following sibling, in order, into `into`. */
function moveFrom(first: Node, into: Node): void {
	let move: Node | null = first;
	while (move) {
		const next: Node | null = move.nextSibling;
		into.appendChild(move);
		move = next;
	}
}

/** Undo every split under `root`, restoring the original DOM shape. Live
 *  ranges in `keep` keep their text positions. */
export function clearLookupSplits(root: ParentNode, keep: readonly Range[] = []): boolean {
	const wraps = Array.from(root.querySelectorAll<HTMLElement>(`.${LOOKUP_WRAP_CLASS}`));
	if (wraps.length === 0) return false;
	for (const wrap of wraps) {
		const block = wrap.parentElement;
		if (!block) {
			wrap.remove();
			continue;
		}
		preservingRanges(block, keep, () => {
			while (wrap.firstChild) block.insertBefore(wrap.firstChild, wrap);
			wrap.remove();
			// Outer clones first (document order): merging one makes the clone
			// of the next inline level adjacent to its original.
			for (const clone of Array.from(block.querySelectorAll<HTMLElement>(`[${CLONE_ATTR}]`))) {
				const orig = clone.previousSibling;
				if (orig instanceof HTMLElement && orig.tagName === clone.tagName) {
					while (clone.firstChild) orig.appendChild(clone.firstChild);
					clone.remove();
				} else {
					clone.removeAttribute(CLONE_ATTR);
				}
			}
			block.classList.remove(JUSTIFY_LAST_CLASS);
			if (!block.getAttribute("class")) block.removeAttribute("class");
			block.normalize();
		});
	}
	return true;
}

/** Whether a split in `block` still starts exactly at fragment `k`'s first
 *  line — false once anything has reflowed under it. */
export function splitStillAligned(block: HTMLElement, k: number): boolean {
	const wrap = block.querySelector<HTMLElement>(`:scope > .${LOOKUP_WRAP_CLASS}`);
	if (!wrap) return false;
	const frags = block.getClientRects();
	const wrapRects = wrap.getClientRects();
	const first = wrapRects[0];
	const frag = frags[k];
	if (!first || !frag) return false;
	return Math.abs(first.top - frag.top) <= 2 && first.left >= frag.left - 2 && first.left <= frag.right;
}
