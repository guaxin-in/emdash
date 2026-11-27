/**
 * Inline HTML to Portable Text spans converter
 *
 * Parses inline HTML elements (strong, em, a, code, etc.) and converts
 * them to Portable Text spans with marks.
 */

import { parseFragment, serialize, serializeOuter, type DefaultTreeAdapterMap } from "parse5";

import { readShortcodeMedia, SHORTCODE_MEDIA_TAG, type ShortcodeMedia } from "./shortcode-media.js";
import type { PortableTextSpan, PortableTextMarkDef } from "./types.js";
import { sanitizeHref } from "./url.js";

// Regex patterns for inline parsing
const WHITESPACE_PATTERN = /\S/;

// Pre-compiled block tag patterns
const BLOCK_TAG_PATTERNS: Record<string, { open: RegExp; close: RegExp }> = {
	p: { open: /^<p[^>]*>/i, close: /<\/p>$/i },
	h1: { open: /^<h1[^>]*>/i, close: /<\/h1>$/i },
	h2: { open: /^<h2[^>]*>/i, close: /<\/h2>$/i },
	h3: { open: /^<h3[^>]*>/i, close: /<\/h3>$/i },
	h4: { open: /^<h4[^>]*>/i, close: /<\/h4>$/i },
	h5: { open: /^<h5[^>]*>/i, close: /<\/h5>$/i },
	h6: { open: /^<h6[^>]*>/i, close: /<\/h6>$/i },
	li: { open: /^<li[^>]*>/i, close: /<\/li>$/i },
	blockquote: { open: /^<blockquote[^>]*>/i, close: /<\/blockquote>$/i },
	figcaption: { open: /^<figcaption[^>]*>/i, close: /<\/figcaption>$/i },
};

// Regex patterns for extracting attributes
const IMG_ALT_PATTERN = /<img[^>]+alt=["']([^"']*)["']/i;
const FIGCAPTION_PATTERN = /<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i;
const IMG_SRC_PATTERN = /<img[^>]+src=["']([^"']*)["']/i;
const URL_AMP_ENTITY_PATTERN = /&amp;/g;
const URL_NUMERIC_AMP_ENTITY_PATTERN = /&#0?38;/g;
const URL_HEX_AMP_ENTITY_PATTERN = /&#x26;/gi;
const HTML_WHITESPACE_PATTERN = /[ \t\n\f\r]+/g;
const SPACE_RUN_PATTERN = / {2,}/g;
const INLINE_MEDIA_PATTERN = new RegExp(`<(?:img|iframe|figure|${SHORTCODE_MEDIA_TAG})\\b`, "i");
const MEDIA_TAGS = new Set(["img", "iframe", "figure", SHORTCODE_MEDIA_TAG]);
const WEB_ADDRESS_PATTERN = /^https?:\/\//i;
const CLASS_SEPARATOR = /\s+/;
const SHORTCODE_PATTERN = /\[\/?[a-z_][\w-]*[\s\]/]/i;
const HTML_WHITESPACE = /[ \t\n\f\r]+/g;
const FREEFORM_BLOCKS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6"]);
const PHRASING_TAGS = new Set([
	"a",
	"strong",
	"b",
	"em",
	"i",
	"u",
	"s",
	"del",
	"sub",
	"sup",
	"code",
	"span",
	"br",
	"img",
	SHORTCODE_MEDIA_TAG,
]);
const PHRASING_ATTRIBUTES: Record<string, Set<string>> = {
	a: new Set(["href", "target", "rel"]),
	img: new Set([
		"src",
		"alt",
		"width",
		"height",
		"class",
		"loading",
		"decoding",
		"srcset",
		"sizes",
	]),
	span: new Set(["style"]),
	[SHORTCODE_MEDIA_TAG]: new Set(["data-media"]),
};
const PLAIN_WEIGHT = /^\s*font-weight:\s*(?:400|normal);?\s*$/i;

type Node = DefaultTreeAdapterMap["node"];
type TextNode = DefaultTreeAdapterMap["textNode"];
type Element = DefaultTreeAdapterMap["element"];

interface ParseResult {
	children: PortableTextSpan[];
	markDefs: PortableTextMarkDef[];
}

/**
 * Parse inline HTML content into Portable Text spans
 */
export function parseInlineContent(html: string, generateKey: () => string): ParseResult {
	const children: PortableTextSpan[] = [];
	const markDefs: PortableTextMarkDef[] = [];
	const markDefMap = new Map<string, string>();

	// Handle whitespace-only input BEFORE stripping (parse5 normalizes whitespace away)
	if (html.length > 0 && !WHITESPACE_PATTERN.test(html)) {
		return {
			children: [{ _type: "span", _key: generateKey(), text: html }],
			markDefs: [],
		};
	}

	// Strip wrapping tags like <p>, <h1>, etc.
	const strippedHtml = stripBlockTags(html);

	// Parse HTML fragment
	const fragment = parseFragment(strippedHtml);

	// Walk the tree and build spans
	walkNodes(fragment.childNodes, children, markDefs, markDefMap, generateKey);

	// Ensure at least one span exists
	if (children.length === 0) {
		children.push({
			_type: "span",
			_key: generateKey(),
			text: "",
		});
	}

	return { children, markDefs };
}

export type InlineMedia =
	| { kind: "image"; src: string; alt?: string; link?: string; caption?: string }
	| { kind: "iframe"; src: string; html: string; caption?: string }
	| { kind: "shortcode"; media: ShortcodeMedia };

export type InlineSegment = ParseResult | { media: InlineMedia };

export function hasInlineMedia(html: string): boolean {
	return INLINE_MEDIA_PATTERN.test(html);
}

/**
 * Parse inline HTML that may hold images or iframes into text runs and the media between them,
 * in document order. Whitespace and line breaks next to a media element are dropped.
 */
/**
 * A list item's text without its media, and the media it holds, in document order
 */
export function parseListItem(
	html: string,
	generateKey: () => string,
): ParseResult & { media: InlineMedia[] } {
	const children: PortableTextSpan[] = [];
	const markDefs: PortableTextMarkDef[] = [];
	const media: InlineMedia[] = [];
	const fragment = parseFragment(stripBlockTags(html));
	walkNodes(fragment.childNodes, children, markDefs, new Map(), generateKey, (element, link) => {
		const href = markDefs.find((markDef) => markDef._key === link)?.href;
		const found = inlineMedia(element, typeof href === "string" ? href : undefined);
		if (found) media.push(found);
		return found !== undefined;
	});
	const text = media.length > 0 ? trimRun(children, true, true) : children;
	const used = new Set(text.flatMap((span) => span.marks ?? []));
	return { children: text, markDefs: markDefs.filter((markDef) => used.has(markDef._key)), media };
}

/**
 * Paragraphs and headings of classic HTML inside a block post, as the browser shows them, or
 * `undefined` when the HTML holds anything the converter can't keep whole
 */
export function freeformText(html: string): string | undefined {
	if (SHORTCODE_PATTERN.test(html)) return undefined;
	const fragment = parseFragment(html);
	const blocks = fragment.childNodes.every(
		(node) =>
			(isTextNode(node) && !node.value.trim()) ||
			(isElement(node) && FREEFORM_BLOCKS.has(node.tagName) && node.attrs.length === 0) ||
			(isElement(node) && node.tagName === SHORTCODE_MEDIA_TAG),
	);
	if (
		!blocks ||
		!isPhrasing(fragment.childNodes.filter(isElement).flatMap((node) => node.childNodes))
	) {
		return undefined;
	}
	collapseText(fragment.childNodes);
	return serialize(fragment);
}

function isPhrasing(nodes: Node[]): boolean {
	return nodes.every(
		(node) =>
			isTextNode(node) ||
			(isElement(node) &&
				PHRASING_TAGS.has(node.tagName) &&
				keepsAttributes(node) &&
				(node.tagName !== "img" || isEmoji(node) || mediaSource(node) !== undefined) &&
				isPhrasing(node.childNodes)),
	);
}

function keepsAttributes(element: Element): boolean {
	const allowed = PHRASING_ATTRIBUTES[element.tagName];
	return element.attrs.every(
		(attr) =>
			allowed?.has(attr.name) === true &&
			!attr.value.includes("<") &&
			!attr.value.includes(">") &&
			(attr.name !== "style" || PLAIN_WEIGHT.test(attr.value)),
	);
}

function collapseText(nodes: Node[]): void {
	nodes.forEach((node, index) => {
		if (isTextNode(node)) {
			const collapsed = node.value.replaceAll(HTML_WHITESPACE, " ");
			const previous = nodes[index - 1];
			const afterBreak = previous && isElement(previous) && previous.tagName === "br";
			node.value = afterBreak ? collapsed.trimStart() : collapsed;
		} else if (isElement(node)) {
			collapseText(node.childNodes);
		}
	});
}

export function parseInlineSegments(html: string, generateKey: () => string): InlineSegment[] {
	if (!hasInlineMedia(html)) {
		return [parseInlineContent(html, generateKey)];
	}

	const children: PortableTextSpan[] = [];
	const markDefs: PortableTextMarkDef[] = [];
	const cuts: Array<{ at: number; media: InlineMedia }> = [];
	const fragment = parseFragment(stripBlockTags(html));
	walkNodes(fragment.childNodes, children, markDefs, new Map(), generateKey, (element, link) => {
		const href = markDefs.find((markDef) => markDef._key === link)?.href;
		const media = inlineMedia(element, typeof href === "string" ? href : undefined);
		if (media) cuts.push({ at: children.length, media });
		return media !== undefined;
	});

	const segments: InlineSegment[] = [];
	const bounds = [0, ...cuts.map((cut) => cut.at), children.length];
	for (let index = 0; index < bounds.length - 1; index++) {
		const spans = trimRun(
			children.slice(bounds[index], bounds[index + 1]),
			index > 0,
			index < cuts.length,
		);
		if (spans.some((span) => span.text.trim())) {
			const used = new Set(spans.flatMap((span) => span.marks ?? []));
			segments.push({
				children: spans,
				markDefs: markDefs.filter((markDef) => used.has(markDef._key)),
			});
		}
		const cut = cuts[index];
		if (cut) segments.push({ media: cut.media });
	}
	return segments;
}

function trimRun(spans: PortableTextSpan[], start: boolean, end: boolean): PortableTextSpan[] {
	const run = [...spans];
	if (start) {
		for (let first = run[0]; first; first = run[0]) {
			first.text = first.text.trimStart();
			if (first.text) break;
			run.shift();
		}
	}
	if (end) {
		for (let last = run.at(-1); last; last = run.at(-1)) {
			last.text = last.text.trimEnd();
			if (last.text) break;
			run.pop();
		}
	}
	return run;
}

function inlineMedia(element: Element, link: string | undefined): InlineMedia | undefined {
	const tag = element.tagName.toLowerCase();
	if (tag === SHORTCODE_MEDIA_TAG) {
		const media = readShortcodeMedia(getAttr(element, "data-media"));
		return media && { kind: "shortcode", media };
	}
	if (tag === "figure") {
		return figureMedia(element, link);
	}
	if (tag === "iframe") {
		const src = frameSource(element);
		return { kind: "iframe", src, html: src ? frameHtml(element, src) : serializeOuter(element) };
	}
	if (isEmoji(element)) return undefined;
	const src = mediaSource(element);
	if (!src) return undefined;
	const alt = getAttr(element, "alt");
	return {
		kind: "image",
		src,
		...(alt === undefined ? {} : { alt }),
		...(link ? { link } : {}),
	};
}

/**
 * A figure holding one image, with its caption and the link around it, or one iframe
 */
function figureMedia(figure: Element, link: string | undefined): InlineMedia | undefined {
	const caption = figure.childNodes.find(
		(node): node is Element => isElement(node) && node.tagName === "figcaption",
	);
	const body = figure.childNodes.filter((node) => node !== caption);
	const images = findElements(body, (element) => element.tagName === "img");
	const frames = findElements(body, (element) => element.tagName === "iframe");
	if (images.length + frames.length !== 1) return undefined;

	const anchor = findElements(
		body,
		(element) =>
			element.tagName === "a" &&
			findElements(element.childNodes, (inner) => inner.tagName === "img").length > 0,
	)[0];
	const href = anchor ? anchorHref(anchor) : undefined;
	const media = frames[0]
		? inlineMedia(frames[0], undefined)
		: inlineMedia(images[0]!, href ?? link);
	const text = caption ? captionText(caption.childNodes) : "";
	return media && text && media.kind !== "shortcode" ? { ...media, caption: text } : media;
}

/**
 * The address a media element loads, preferring the lazy-load attribute over a placeholder.
 * Protocol-relative addresses get `https:`.
 */
function mediaSource(element: Element): string | undefined {
	const candidates = [
		getAttr(element, "data-src"),
		getAttr(element, "data-lazy-src"),
		getAttr(element, "src"),
	];
	const src = candidates.find(
		(value) => value && value.trim() !== "about:blank" && !value.trim().startsWith("data:"),
	);
	if (!src) return undefined;
	const trimmed = src.trim();
	return trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
}

function frameHtml(element: Element, src: string): string {
	const attrs = element.attrs.filter(
		(attr) => attr.name !== "src" && attr.name !== "data-src" && attr.name !== "data-lazy-src",
	);
	return serializeOuter({ ...element, attrs: [{ name: "src", value: src }, ...attrs] });
}

function isEmoji(element: Element): boolean {
	const classes = (getAttr(element, "class") ?? "").split(CLASS_SEPARATOR);
	return classes.includes("emoji") || classes.includes("wp-smiley");
}

/**
 * An iframe embeds only a web page: any other scheme keeps the iframe as HTML
 */
function frameSource(element: Element): string {
	const src = mediaSource(element) ?? "";
	return WEB_ADDRESS_PATTERN.test(src) ? src : "";
}

/**
 * Strip common block-level wrapper tags
 */
function stripBlockTags(html: string): string {
	// Remove leading/trailing whitespace
	let stripped = html.trim();

	// Strip common block wrappers
	const blockTags = ["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "figcaption"];

	for (const tag of blockTags) {
		const patterns = BLOCK_TAG_PATTERNS[tag];
		if (patterns && patterns.open.test(stripped) && patterns.close.test(stripped)) {
			stripped = stripped.replace(patterns.open, "").replace(patterns.close, "").trim();
			break;
		}
	}

	return stripped;
}

/**
 * Walk DOM nodes in document order and build spans
 */
function walkNodes(
	nodes: Node[],
	children: PortableTextSpan[],
	markDefs: PortableTextMarkDef[],
	markDefMap: Map<string, string>,
	generateKey: () => string,
	onMedia?: (element: Element, link: string | undefined) => boolean,
): void {
	let floor = 0;
	const pending: PendingNode[] = [];
	pushChildren(pending, nodes, [], undefined);
	for (let entry = pending.pop(); entry; entry = pending.pop()) {
		const { node, marks: currentMarks, link: currentLink } = entry;
		if (isTextNode(node)) {
			const text = node.value;
			if (text) {
				// Handle line breaks in text
				const parts = text.split("\n");
				for (let i = 0; i < parts.length; i++) {
					const part = parts[i];
					if (part || i > 0) {
						// Add text span
						if (part) {
							children.push({
								_type: "span",
								_key: generateKey(),
								text: part,
								marks: currentMarks.length > 0 ? [...currentMarks] : undefined,
							});
						}
						// Add newline (except after last part)
						if (i < parts.length - 1) {
							// Append newline to previous span or create new one
							if (children.length > floor) {
								const lastChild = children.at(-1);
								if (lastChild) {
									lastChild.text += "\n";
								}
							} else {
								children.push({
									_type: "span",
									_key: generateKey(),
									text: "\n",
								});
							}
						}
					}
				}
			}
		} else if (isElement(node)) {
			const tagName = node.tagName.toLowerCase();

			// Handle <br> as newline
			if (tagName === "br") {
				if (children.length > floor) {
					const lastChild = children.at(-1);
					if (lastChild) {
						lastChild.text += "\n";
					}
				} else {
					children.push({
						_type: "span",
						_key: generateKey(),
						text: "\n",
					});
				}
				continue;
			}

			if (tagName === "img" && isEmoji(node)) {
				const alt = getAttr(node, "alt");
				if (alt) {
					children.push({
						_type: "span",
						_key: generateKey(),
						text: alt,
						marks: currentMarks.length > 0 ? [...currentMarks] : undefined,
					});
				}
				continue;
			}

			if (onMedia && MEDIA_TAGS.has(tagName) && onMedia(node, currentLink)) {
				floor = children.length;
				continue;
			}

			// Get mark for this element
			const markResult = getMarkForElement(node, markDefs, markDefMap, generateKey);
			let newMarks = currentMarks;
			let newLink = currentLink;
			if (markResult && !currentMarks.includes(markResult)) {
				if (tagName === "a") {
					// A span keeps only its innermost link
					newMarks = [...currentMarks.filter((mark) => mark !== currentLink), markResult];
					newLink = markResult;
				} else {
					newMarks = [...currentMarks, markResult];
				}
			}

			pushChildren(pending, node.childNodes, newMarks, newLink);
		}
	}
}

interface PendingNode {
	node: Node;
	marks: string[];
	link: string | undefined;
}

/**
 * Queue nodes so that popping them yields document order
 */
function pushChildren(
	pending: PendingNode[],
	nodes: Node[],
	marks: string[],
	link: string | undefined,
): void {
	for (let i = nodes.length - 1; i >= 0; i--) {
		pending.push({ node: nodes[i]!, marks, link });
	}
}

/**
 * Get the Portable Text mark for an HTML element
 */
function getMarkForElement(
	element: Element,
	markDefs: PortableTextMarkDef[],
	markDefMap: Map<string, string>,
	generateKey: () => string,
): string | null {
	const tagName = element.tagName.toLowerCase();

	switch (tagName) {
		case "strong":
		case "b":
			return "strong";

		case "em":
		case "i":
			return "em";

		case "u":
			return "underline";

		case "s":
		case "strike":
		case "del":
			return "strike-through";

		case "code":
			return "code";

		case "sup":
			return "superscript";

		case "sub":
			return "subscript";

		case "a": {
			const href = anchorHref(element);
			const target = getAttr(element, "target");

			// Check if we already have a markDef for this href
			const existingKey = markDefMap.get(href);
			if (existingKey) {
				return existingKey;
			}

			// Create new mark definition
			const key = generateKey();
			const markDef: PortableTextMarkDef = {
				_type: "link",
				_key: key,
				href,
			};
			if (target === "_blank") {
				markDef.blank = true;
			}
			markDefs.push(markDef);
			markDefMap.set(href, key);
			return key;
		}

		default:
			// Unknown inline element - ignore the tag, process children
			return null;
	}
}

/**
 * Where a link goes in the CMS. A link to the attachment page of the image it holds goes to the
 * image file, since the CMS has no attachment pages.
 */
function anchorHref(anchor: Element): string {
	const rel = (getAttr(anchor, "rel") ?? "").toLowerCase().split(CLASS_SEPARATOR);
	const image = rel.includes("attachment")
		? findElement(anchor.childNodes, (element) => element.tagName === "img")
		: undefined;
	const file = image && mediaSource(image);
	return sanitizeHref(file ?? getAttr(anchor, "href"));
}

/**
 * Get attribute value from element
 */
function getAttr(element: Element, name: string): string | undefined {
	const attr = element.attrs.find((a) => a.name.toLowerCase() === name);
	return attr?.value;
}

/**
 * Type guard for text nodes
 */
function isTextNode(node: Node): node is TextNode {
	return node.nodeName === "#text";
}

/**
 * Type guard for elements
 */
function isElement(node: Node): node is Element {
	return "tagName" in node;
}

/**
 * Extract plain text from HTML (for alt text, captions)
 */
export function extractText(html: string): string {
	const fragment = parseFragment(html);
	return getTextContent(fragment.childNodes);
}

/**
 * Concatenate text content, trimming each element's text as a unit:
 * whitespace is kept only when its innermost element has non-whitespace
 * text both before and after it.
 */
function getTextContent(nodes: Node[]): string {
	let text = "";
	const open: Array<{ nodes: Node[]; index: number; textStart: number }> = [
		{ nodes, index: 0, textStart: 0 },
	];
	// Whitespace awaiting later text in the same element, in document order
	const pendingSpace: Array<{ depth: number; space: string }> = [];

	for (;;) {
		const depth = open.length;
		const current = open[depth - 1]!;
		const node = current.nodes[current.index++];
		if (node === undefined) {
			open.pop();
			while (pendingSpace.at(-1)?.depth === depth) {
				pendingSpace.pop();
			}
			if (open.length === 0) {
				return text;
			}
		} else if (isTextNode(node)) {
			const value = node.value;
			const afterLeading = value.trimStart();
			const body = afterLeading.trimEnd();
			const hasEarlierText = text.length > current.textStart;
			if (!body) {
				if (hasEarlierText && value) {
					pendingSpace.push({ depth, space: value });
				}
				continue;
			}
			for (const pending of pendingSpace) {
				text += pending.space;
			}
			pendingSpace.length = 0;
			if (hasEarlierText) {
				text += value.slice(0, value.length - afterLeading.length);
			}
			text += body;
			const trailing = afterLeading.slice(body.length);
			if (trailing) {
				pendingSpace.push({ depth, space: trailing });
			}
		} else if (isElement(node)) {
			open.push({ nodes: node.childNodes, index: 0, textStart: text.length });
		}
	}
}

/**
 * Extract alt text from an img element in HTML
 */
export function extractAlt(html: string): string | undefined {
	if (!IMG_ALT_PATTERN.test(html)) {
		return undefined;
	}
	const image = findElement(
		parseFragment(html).childNodes,
		(element) => element.tagName === "img" && getAttr(element, "alt") !== undefined,
	);
	return image ? getAttr(image, "alt") : undefined;
}

function findElement(nodes: Node[], matches: (element: Element) => boolean): Element | undefined {
	return findElements(nodes, matches, 1)[0];
}

function findElements(
	nodes: Node[],
	matches: (element: Element) => boolean,
	limit = Infinity,
): Element[] {
	const found: Element[] = [];
	const pending = nodes.toReversed();
	for (let node = pending.pop(); node && found.length < limit; node = pending.pop()) {
		if (!isElement(node)) continue;
		if (matches(node)) found.push(node);
		pending.push(...node.childNodes.toReversed());
	}
	return found;
}

/**
 * Extract caption from a figcaption element
 */
export function extractCaption(html: string): string | undefined {
	const match = html.match(FIGCAPTION_PATTERN);
	if (match?.[1]) {
		return captionText(parseFragment(match[1]).childNodes);
	}
	return undefined;
}

/**
 * Caption text as a reader sees it: runs of whitespace show as one space, `<br>` as a line break,
 * and the caption is trimmed only at its ends and around its line breaks.
 */
function captionText(nodes: Node[]): string {
	let text = "";
	const pending = nodes.toReversed();
	for (let node = pending.pop(); node; node = pending.pop()) {
		if (isTextNode(node)) {
			text += node.value.replace(HTML_WHITESPACE_PATTERN, " ");
		} else if (isElement(node)) {
			if (node.tagName === "br") {
				text += "\n";
			} else if (node.tagName === "img") {
				text += getAttr(node, "alt") ?? "";
			} else {
				pending.push(...node.childNodes.toReversed());
			}
		}
	}
	return text
		.split("\n")
		.map((line) => line.replace(SPACE_RUN_PATTERN, " ").trim())
		.join("\n")
		.trim();
}

/**
 * Extract src from an img element
 */
export function extractSrc(html: string): string | undefined {
	const match = html.match(IMG_SRC_PATTERN);
	if (!match?.[1]) return undefined;
	// Decode HTML entities in URLs
	return decodeUrlEntities(match[1]);
}

/**
 * Decode HTML entities commonly found in URLs
 */
export function decodeUrlEntities(url: string): string {
	return url
		.replace(URL_AMP_ENTITY_PATTERN, "&")
		.replace(URL_NUMERIC_AMP_ENTITY_PATTERN, "&")
		.replace(URL_HEX_AMP_ENTITY_PATTERN, "&");
}
