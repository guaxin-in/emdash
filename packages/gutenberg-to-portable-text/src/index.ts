/**
 * Gutenberg to Portable Text Converter
 *
 * Converts WordPress Gutenberg block content to Portable Text format.
 * Uses @wordpress/block-serialization-default-parser to parse the hybrid
 * HTML+JSON format that WordPress uses.
 */

import { parse } from "@wordpress/block-serialization-default-parser";

import { classicToHtml } from "./classic.js";
import {
	extractText,
	hasInlineMedia,
	freeformText,
	parseInlineContent,
	parseInlineSegments,
	parseListItem,
} from "./inline.js";
import { listNumbering, olReversed, olStart, type ListNumbering } from "./list-numbering.js";
import { mediaBlock, shortcodeMediaBlock } from "./media.js";
import { splitShortcodeMedia } from "./shortcode-media.js";
import { expandMediaShortcodes } from "./shortcodes.js";
import { table as tableTransformer } from "./transformers/core.js";
import { getTransformer } from "./transformers/index.js";
import type {
	GutenbergBlock,
	PortableTextBlock,
	PortableTextTextBlock,
	ConvertOptions,
	TransformContext,
} from "./types.js";

// Regex patterns for HTML parsing and conversion
const BLOCK_ELEMENT_PATTERN =
	/<(p|h[1-6]|blockquote|pre|ul|ol|figure|div|hr)\b[^>]*>([\s\S]*?)<\/\1>|<(hr|br)\b[^<>]*>|<img\s+[^>]+\/?>|<iframe\b[^>]*>[\s\S]*?<\/iframe>/giu;
const WORD_CHARACTER_PATTERN = /\w/;
const TABLE_BLOCK_CONTENT_PATTERN = /<(?:img|h[1-6]|ul|ol|pre|blockquote|hr)\b/i;
const MERGED_CELL_PATTERN = /\b(?:colspan|rowspan)\s*=\s*(?:["']\s*)?(?:[2-9]|[1-9]\d)/i;
const TABLE_ROW_TAG_PATTERN = /<tr\b/gi;
const TABLE_CELL_TAG_PATTERN = /<t[dh]\b/gi;
const TABLE_ROW_END_TAG_PATTERN = /<\/tr>/gi;
const TABLE_CELL_END_TAG_PATTERN = /<\/t[dh]>/gi;
const BLOCK_END_INSIDE_CELL_PATTERN = /<\/(?:p|div)>(?!\s*<\/(?:p|div|t[dh])>)/gi;
const BLOCK_START_INSIDE_CELL_PATTERN =
	/(?<!(?:<(?:t[dh]|p|div)\b[^>]*>|<br\s*\/?>)\s*)<(?:p|div)\b/gi;
const ALL_WHITESPACE_PATTERN = /\s+/g;
const PARAGRAPH_PATTERN = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
const LIST_ITEM_PATTERN = /<li[^>]*>([\s\S]*?)<\/li>/gu;
const CODE_TAG_PATTERN = /<code[^>]*>([\s\S]*?)<\/code>/i;
const AMP_ENTITY_PATTERN = /&amp;/g;
const LESS_THAN_ENTITY_PATTERN = /&lt;/g;
const GREATER_THAN_ENTITY_PATTERN = /&gt;/g;
const QUOTE_ENTITY_PATTERN = /&quot;/g;
const APOS_ENTITY_PATTERN = /&#039;/g;
const NUMERIC_AMP_ENTITY_PATTERN = /&#0?38;/g;
const HEX_AMP_ENTITY_PATTERN = /&#x26;/gi;
const NBSP_ENTITY_PATTERN = /&nbsp;/g;

// Re-export types
export type {
	GutenbergBlock,
	PortableTextBlock,
	PortableTextTextBlock,
	PortableTextImageBlock,
	PortableTextCodeBlock,
	PortableTextEmbedBlock,
	PortableTextGalleryBlock,
	PortableTextColumnsBlock,
	PortableTextBreakBlock,
	PortableTextHtmlBlock,
	PortableTextButtonBlock,
	PortableTextButtonsBlock,
	PortableTextCoverBlock,
	PortableTextFileBlock,
	PortableTextPullquoteBlock,
	WordPressAttachment,
	WordPressAttachments,
	PortableTextSpan,
	PortableTextMarkDef,
	ConvertOptions,
	BlockTransformer,
	TransformContext,
} from "./types.js";

// Re-export transformers for customization
export { defaultTransformers, fallbackTransformer } from "./transformers/index.js";
export { shortcodeAttachmentNeeds } from "./shortcodes.js";
export * as coreTransformers from "./transformers/core.js";
export * as embedTransformers from "./transformers/embed.js";

// Re-export inline utilities
export {
	parseInlineContent,
	extractText,
	extractAlt,
	extractCaption,
	extractSrc,
} from "./inline.js";

/**
 * Default key generator
 */
function createKeyGenerator(): () => string {
	let counter = 0;
	return () => {
		counter++;
		return `key-${counter}-${Math.random().toString(36).substring(2, 7)}`;
	};
}

/**
 * Normalize parsed blocks from the WP parser into our GutenbergBlock type.
 * The WP parser returns `attrs: Record<string, any> | null`, so we normalize
 * null attrs to empty objects and recursively process innerBlocks.
 */
function normalizeBlocks(blocks: ReturnType<typeof parse>): GutenbergBlock[] {
	return blocks.map(
		(block): GutenbergBlock => ({
			blockName: block.blockName,
			attrs: (block.attrs ?? {}) satisfies Record<string, unknown>,
			innerHTML: block.innerHTML,
			innerBlocks: normalizeBlocks(block.innerBlocks),
			innerContent: block.innerContent,
		}),
	);
}

/**
 * Convert WordPress Gutenberg content to Portable Text
 *
 * @param content - WordPress post content (HTML with Gutenberg block comments)
 * @param options - Conversion options
 * @returns Array of Portable Text blocks
 *
 * @example
 * ```ts
 * const portableText = gutenbergToPortableText(`
 *   <!-- wp:paragraph -->
 *   <p>Hello <strong>world</strong>!</p>
 *   <!-- /wp:paragraph -->
 * `);
 * // → [{ _type: "block", style: "normal", children: [...] }]
 * ```
 */
export function gutenbergToPortableText(
	content: string,
	options: ConvertOptions = {},
): PortableTextBlock[] {
	// Handle empty content
	if (!content || !content.trim()) {
		return [];
	}

	// Check if content has Gutenberg blocks
	const hasBlocks = content.includes("<!-- wp:");

	if (!hasBlocks) {
		return htmlToPortableText(classicToHtml(content, options.attachments), options);
	}

	// Parse Gutenberg blocks
	const blocks = normalizeBlocks(parse(content));

	// Create key generator
	const generateKey = options.keyGenerator || createKeyGenerator();

	// Create transform context
	const context = createTransformContext(options, generateKey);

	// Transform blocks
	return blocks.flatMap((block) => transformBlock(block, options, context));
}

/**
 * Convert plain HTML (classic editor) to Portable Text
 */
export function htmlToPortableText(
	html: string,
	options: ConvertOptions = {},
): PortableTextBlock[] {
	const generateKey = options.keyGenerator || createKeyGenerator();
	const blocks: PortableTextBlock[] = [];

	// Split on block-level elements (including standalone img tags)
	let lastIndex = 0;
	let match;

	const pushInline = (fragment: string, style: PortableTextTextBlock["style"]) => {
		if (!fragment.trim()) return;
		for (const segment of parseInlineSegments(fragment, generateKey)) {
			if ("media" in segment) {
				blocks.push(mediaBlock(segment.media, generateKey));
			} else if (segment.children.some((child) => child.text.trim())) {
				blocks.push({
					_type: "block",
					_key: generateKey(),
					style,
					children: segment.children,
					markDefs: segment.markDefs.length > 0 ? segment.markDefs : undefined,
				});
			}
		}
	};

	const pushListItem = (
		fragment: string,
		listItem: "bullet" | "number",
		numbering: ListNumbering | undefined,
	) => {
		const { children, markDefs, media } = hasInlineMedia(fragment)
			? parseListItem(fragment, generateKey)
			: { ...parseInlineContent(fragment, generateKey), media: [] };
		for (const found of media) blocks.push(mediaBlock(found, generateKey));
		if (media.length > 0 && !children.some((span) => span.text.trim())) return;
		blocks.push({
			_type: "block",
			_key: generateKey(),
			style: "normal",
			listItem,
			level: 1,
			...numbering,
			children,
			markDefs: markDefs.length > 0 ? markDefs : undefined,
		});
	};

	const pushParagraphs = (fragment: string, style: PortableTextTextBlock["style"]) => {
		let last = 0;
		for (const paragraph of fragment.matchAll(PARAGRAPH_PATTERN)) {
			pushInline(fragment.slice(last, paragraph.index), style);
			pushInline(paragraph[1] ?? "", style);
			last = paragraph.index + paragraph[0].length;
		}
		pushInline(fragment.slice(last), style);
	};

	const tables = findClassicTables(html);
	let nextTable = 0;
	// Tables that would lose content are skipped here and read as plain HTML by the scan below.
	const pushTablesBefore = (end: number) => {
		while (nextTable < tables.length && tables[nextTable]!.start < end) {
			const table = tables[nextTable++]!;
			if (table.start < lastIndex || table.nested) continue;
			const tableBlocks = classicTableToPortableText(
				html.slice(table.start, table.end),
				options,
				generateKey,
			);
			if (tableBlocks.length === 0) continue;

			pushInline(html.slice(lastIndex, table.start), "normal");
			blocks.push(...tableBlocks);
			lastIndex = table.end;
		}
	};

	while ((match = BLOCK_ELEMENT_PATTERN.exec(html)) !== null) {
		pushTablesBefore(match.index);
		if (lastIndex > match.index) {
			// A table took in this element: resume the scan after the table.
			BLOCK_ELEMENT_PATTERN.lastIndex = lastIndex;
			continue;
		}

		const fullMatch = match[0];
		const tag = (match[1] || match[3] || "").toLowerCase();
		const content = match[2] || "";

		pushInline(html.slice(lastIndex, match.index), "normal");
		lastIndex = match.index + match[0].length;

		if (!tag) {
			pushInline(fullMatch, "normal");
			continue;
		}

		switch (tag) {
			case "p":
				pushInline(content, "normal");
				break;

			case "div":
				pushParagraphs(content, "normal");
				break;

			case "h1":
			case "h2":
			case "h3":
			case "h4":
			case "h5":
			case "h6":
				pushInline(content, tag);
				break;

			case "blockquote":
				pushParagraphs(content, "blockquote");
				break;

			case "pre": {
				// Extract code content
				const codeMatch = content.match(CODE_TAG_PATTERN);
				const parts = splitShortcodeMedia(codeMatch?.[1] || content);
				for (const part of parts) {
					if (typeof part !== "string") {
						blocks.push(shortcodeMediaBlock(part, generateKey));
					} else if (parts.length === 1 || part.trim()) {
						blocks.push({
							_type: "code",
							_key: generateKey(),
							code: decodeHtmlEntities(part),
						});
					}
				}
				break;
			}

			case "ul":
			case "ol": {
				const listItem = tag === "ol" ? "number" : "bullet";
				const numbering =
					tag === "ol"
						? listNumbering(olStart(fullMatch), olReversed(fullMatch), generateKey)
						: undefined;
				let liMatch;
				while ((liMatch = LIST_ITEM_PATTERN.exec(content)) !== null) {
					pushListItem(liMatch[1] || "", listItem, numbering);
				}
				break;
			}

			case "hr": {
				blocks.push({
					_type: "break",
					_key: generateKey(),
					style: "lineBreak",
				});
				break;
			}

			case "figure":
				pushInline(fullMatch, "normal");
				break;
		}
	}
	pushTablesBefore(html.length);

	pushInline(html.slice(lastIndex), "normal");

	return blocks;
}

/**
 * Create transform context for recursive block transformation
 */
function createTransformContext(
	options: ConvertOptions,
	generateKey: () => string,
): TransformContext {
	const context: TransformContext = {
		generateKey,
		parseInlineContent: (html: string) => parseInlineContent(html, generateKey),
		transformBlocks: (blocks: GutenbergBlock[]) =>
			blocks.flatMap((block) => transformBlock(block, options, context)),
	};
	return context;
}

interface ClassicTable {
	start: number;
	end: number;
	nested: boolean;
}

/**
 * Find each `<table` start tag outside HTML comments in source order, with the first `</table>`
 * after it. A table whose span holds the start of another one ends at the inner table's end tag,
 * so it is marked as nested and never converted itself. Searches with `indexOf` only: a regular
 * expression for the span backtracks polynomially on unclosed tags.
 */
function findClassicTables(html: string): ClassicTable[] {
	const tables: ClassicTable[] = [];
	let tagEnd = -1;
	let close = -1;
	let commentStart = html.indexOf("<!--");
	let commentEnd = -1;
	for (
		let start = html.indexOf("<table");
		start !== -1;
		start = html.indexOf("<table", start + 1)
	) {
		while (commentStart !== -1 && commentStart < start) {
			// `<!-->` and `<!--->` end at their own `>`, as HTML parses them.
			const commentClose = html.indexOf("-->", commentStart + 2);
			if (commentClose === -1) return tables;
			commentEnd = commentClose + 3;
			commentStart = html.indexOf("<!--", commentEnd);
		}
		if (start < commentEnd) continue;
		if (WORD_CHARACTER_PATTERN.test(html.charAt(start + 6))) continue;
		if (tagEnd < start + 6) tagEnd = html.indexOf(">", start + 6);
		if (tagEnd === -1) break;
		if (close <= tagEnd) close = html.indexOf("</table>", tagEnd + 1);
		if (close === -1) break;
		const previous = tables.at(-1);
		if (previous && start < previous.end) previous.nested = true;
		tables.push({ start, end: close + "</table>".length, nested: false });
	}
	return tables;
}

/**
 * Convert a classic-editor `<table>` with the `core/table` transformer, or return no blocks
 * when the result would lose part of the table. The transformer emits text-only cells without
 * colspan or rowspan, needs end tags on rows and cells, and skips text outside the rows it
 * reads, such as a caption or footer rows.
 */
function classicTableToPortableText(
	html: string,
	options: ConvertOptions,
	generateKey: () => string,
): PortableTextBlock[] {
	const rowTags = html.match(TABLE_ROW_TAG_PATTERN)?.length ?? 0;
	const cellTags = html.match(TABLE_CELL_TAG_PATTERN)?.length ?? 0;
	if (
		TABLE_BLOCK_CONTENT_PATTERN.test(html) ||
		MERGED_CELL_PATTERN.test(html) ||
		// The transformer's row and cell patterns rescan the rest of the table from every start
		// tag that has no end tag.
		(html.match(TABLE_ROW_END_TAG_PATTERN)?.length ?? 0) < rowTags ||
		(html.match(TABLE_CELL_END_TAG_PATTERN)?.length ?? 0) < cellTags
	) {
		return [];
	}

	// Cells keep inline content only, so paragraphs in one cell are separated by a line break.
	const cellHtml = html
		.replace(BLOCK_END_INSIDE_CELL_PATTERN, "$&<br>")
		.replace(BLOCK_START_INSIDE_CELL_PATTERN, "<br>$&");
	const block: GutenbergBlock = {
		blockName: "core/table",
		attrs: {},
		innerHTML: cellHtml,
		innerBlocks: [],
		innerContent: [cellHtml],
	};
	const converted = tableTransformer(block, options, createTransformContext(options, generateKey));
	const table = converted[0];
	if (table?._type !== "table") {
		return [];
	}

	const cells = table.rows.flatMap((row) => row.cells);
	const cellText = cells.flatMap((cell) => cell.content.map((span) => span.text)).join("");
	const withoutWhitespace = (text: string) => text.replace(ALL_WHITESPACE_PATTERN, "");
	const keepsEverything =
		table.rows.length === rowTags &&
		cells.length === cellTags &&
		withoutWhitespace(cellText) === withoutWhitespace(extractText(html));
	return keepsEverything ? converted : [];
}

/**
 * Transform a single block
 */
function transformBlock(
	block: GutenbergBlock,
	options: ConvertOptions,
	context: TransformContext,
): PortableTextBlock[] {
	if (!block.blockName && block.innerBlocks.length === 0 && block.innerHTML.trim()) {
		const html = freeformText(expandMediaShortcodes(block.innerHTML, options.attachments));
		if (html !== undefined) {
			return htmlToPortableText(html, { ...options, keyGenerator: context.generateKey });
		}
	}
	const transformer = getTransformer(block.blockName, options.customTransformers);
	return transformer(block, options, context);
}

/**
 * Decode HTML entities
 */
function decodeHtmlEntities(html: string): string {
	return html
		.replace(LESS_THAN_ENTITY_PATTERN, "<")
		.replace(GREATER_THAN_ENTITY_PATTERN, ">")
		.replace(AMP_ENTITY_PATTERN, "&")
		.replace(QUOTE_ENTITY_PATTERN, '"')
		.replace(APOS_ENTITY_PATTERN, "'")
		.replace(NUMERIC_AMP_ENTITY_PATTERN, "&") // &#038; or &#38;
		.replace(HEX_AMP_ENTITY_PATTERN, "&") // &#x26;
		.replace(NBSP_ENTITY_PATTERN, " ");
}

/**
 * Parse Gutenberg blocks without converting to Portable Text
 * Useful for inspection and debugging
 */
export function parseGutenbergBlocks(content: string): GutenbergBlock[] {
	if (!content || !content.trim()) {
		return [];
	}
	return normalizeBlocks(parse(content));
}
