/**
 * Classic editor content as WordPress shows it: `wpautop`, then the media shortcodes.
 *
 * Ported from `wp-includes/formatting.php` and `wp-includes/media.php`. PCRE's `\s` without the
 * `u` flag excludes U+00A0, so whitespace here is spelled out instead of using JavaScript's `\s`.
 */

import { expandMediaShortcodes, phpTrim, shortcodeAttributes } from "./shortcodes.js";
import type { WordPressAttachments } from "./types.js";

const S = "[ \\t\\n\\r\\f\\v]";
const ALL_BLOCKS =
	"(?:table|thead|tfoot|caption|col|colgroup|tbody|tr|td|th|div|dl|dd|dt|ul|ol|li|pre|form|map|area|blockquote|address|style|p|h[1-6]|hr|fieldset|legend|section|article|aside|hgroup|header|footer|nav|figure|figcaption|details|menu|summary)";

const DOUBLE_BR = new RegExp(`<br${S}*/?>${S}*<br${S}*/?>`, "g");
const BLOCK_OPEN = new RegExp(`(<${ALL_BLOCKS}[ \\t\\n\\r\\f\\v/>])`, "g");
const BLOCK_CLOSE = new RegExp(`(</${ALL_BLOCKS}>)`, "g");
const HR = new RegExp(`(<hr${S}*?/?>)`, "g");
const OPTION_OPEN = new RegExp(`${S}*<option`, "g");
const OPTION_CLOSE = new RegExp(`</option>${S}*`, "g");
const OBJECT_OPEN = new RegExp(`(<object[^<>]*>)${S}*`, "g");
const OBJECT_CLOSE = new RegExp(`${S}*</object>`, "g");
const OBJECT_PARAM = new RegExp(`${S}*(</?(?:param|embed)[^<>]*>)${S}*`, "g");
const MEDIA_OPEN = new RegExp(`([<\\[](?:audio|video)[^>\\]]*[>\\]])${S}*`, "g");
const MEDIA_CLOSE = new RegExp(`${S}*([<\\[]/(?:audio|video)[>\\]])`, "g");
const MEDIA_SOURCE = new RegExp(`${S}*(<(?:source|track)[^<>]*>)${S}*`, "g");
const FIGCAPTION_OPEN = new RegExp(`${S}*(<figcaption[^<>]*>)`, "g");
const FIGCAPTION_CLOSE = /<\/figcaption>[ \t\n\r\f\v]*/g;
const MANY_NEWLINES = /\n\n+/g;
const PARAGRAPH_SPLIT = new RegExp(`\\n${S}*\\n`);
const EMPTY_PARAGRAPH = new RegExp(`<p>${S}*</p>`, "g");
const PARAGRAPH_IN_CONTAINER = /<p>([^<]+)<\/(div|address|form)>/g;
const PARAGRAPH_AROUND_BLOCK = new RegExp(`<p>${S}*(</?${ALL_BLOCKS}[^<>]*>)${S}*</p>`, "g");
const PARAGRAPH_BEFORE_QUOTE = /<p><blockquote((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
const PARAGRAPH_BEFORE_BLOCK = new RegExp(`<p>${S}*(</?${ALL_BLOCKS}[^<>]*>)`, "g");
const PARAGRAPH_AFTER_BLOCK = new RegExp(`(</?${ALL_BLOCKS}[^<>]*>)${S}*</p>`, "g");
const PRESERVED_ELEMENT = /<(script|style|svg|math)/g;
const WHITESPACE_RUN = /[ \t\n\r\f\v]+/g;
const BR_AFTER_BLOCK = new RegExp(`(</?${ALL_BLOCKS}[^<>]*>)${S}*<br />`, "g");
const BR_BEFORE_BLOCK = new RegExp(
	`<br />(${S}*</?(?:p|li|div|dl|dd|dt|th|pre|td|ul|ol)[^<>]*>)`,
	"g",
);
const LAST_NEWLINE = /\n<\/p>(?=\n?$)/;
const HTML_SPLIT = /(<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<[^>]*>?)/;

const MEDIA_SHORTCODES = "caption|wp_caption|embedyt";
const SHORTCODE_IN_PARAGRAPH = new RegExp(`<p>${S}*\\[(${MEDIA_SHORTCODES})(?![\\w-])`, "g");
const PARAGRAPH_END = new RegExp(`${S}*</p>`, "y");
const CAPTION_OPEN = /\[(caption|wp_caption)\b([^\][]*)\]/g;
const CAPTION_CONTENT = /((?:<a [^>]+>\s*)?<img [^>]+>(?:\s*<\/a>)?)([\s\S]*)/i;
const EMBEDYT_SHORTCODE =
	/(\[?)\[embedyt\][ \t\n\r\f\v]*(https?:\/\/[^\s"<>[\]]+)[ \t\n\r\f\v]*\[\/embedyt\](\]?)/g;

/**
 * Convert classic editor content to the HTML WordPress shows for it
 */
export function classicToHtml(text: string, attachments?: WordPressAttachments): string {
	return expandMediaShortcodes(mediaShortcodes(shortcodeUnautop(wpautop(text))), attachments);
}

/**
 * Port of WordPress `wpautop()` with `$br = true`
 */
export function wpautop(input: string): string {
	if (phpTrim(input) === "") {
		return "";
	}

	let text = `${input}\n`;
	const preTags = new Map<string, string>();

	if (text.includes("<pre")) {
		const parts = text.split("</pre>");
		const last = parts.pop() ?? "";
		text = "";
		let index = 0;
		for (const part of parts) {
			const start = part.indexOf("<pre");
			if (start === -1) {
				text += part;
				continue;
			}
			const name = `<pre wp-pre-tag-${index}></pre>`;
			preTags.set(name, `${part.slice(start)}</pre>`);
			text += part.slice(0, start) + name;
			index++;
		}
		text += last;
	}

	text = text.replace(DOUBLE_BR, "\n\n");
	text = text.replace(BLOCK_OPEN, "\n\n$1");
	text = text.replace(BLOCK_CLOSE, "$1\n\n");
	text = text.replace(HR, "$1\n\n");
	text = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
	text = replaceInHtmlTags(text, "\n", " <!-- wpnl --> ");

	if (text.includes("<option")) {
		text = text.replace(OPTION_OPEN, "<option").replace(OPTION_CLOSE, "</option>");
	}

	if (text.includes("</object>")) {
		text = text
			.replace(OBJECT_OPEN, "$1")
			.replace(OBJECT_CLOSE, "</object>")
			.replace(OBJECT_PARAM, "$1");
	}

	if (text.includes("<source") || text.includes("<track")) {
		text = text.replace(MEDIA_OPEN, "$1").replace(MEDIA_CLOSE, "$1").replace(MEDIA_SOURCE, "$1");
	}

	if (text.includes("<figcaption")) {
		text = text.replace(FIGCAPTION_OPEN, "$1").replace(FIGCAPTION_CLOSE, "</figcaption>");
	}

	text = text.replace(MANY_NEWLINES, "\n\n");

	text = text
		.split(PARAGRAPH_SPLIT)
		.filter((paragraph) => paragraph !== "")
		.map((paragraph) => `<p>${trimNewlines(paragraph)}</p>\n`)
		.join("");

	text = text.replace(EMPTY_PARAGRAPH, "");
	text = text.replace(PARAGRAPH_IN_CONTAINER, "<p>$1</p></$2>");
	text = text.replace(PARAGRAPH_AROUND_BLOCK, "$1");
	text = unwrapListItems(text);
	text = text.replace(PARAGRAPH_BEFORE_QUOTE, "<blockquote$1><p>");
	text = text.replaceAll("</blockquote></p>", "</p></blockquote>");
	text = text.replace(PARAGRAPH_BEFORE_BLOCK, "$1");
	text = text.replace(PARAGRAPH_AFTER_BLOCK, "$1");

	text = preserveNewlines(text);
	text = text.replaceAll("<br>", "<br />").replaceAll("<br/>", "<br />");
	text = newlinesToBreaks(text);
	text = text.replaceAll("<WPPreserveNewline />", "\n");

	text = text.replace(BR_AFTER_BLOCK, "$1");
	text = text.replace(BR_BEFORE_BLOCK, "$1");
	text = text.replace(LAST_NEWLINE, "</p>");

	for (const [name, pre] of preTags) {
		text = text.replaceAll(name, () => pre);
	}

	if (text.includes("<!-- wpnl -->")) {
		text = text.replaceAll(" <!-- wpnl --> ", "\n").replaceAll("<!-- wpnl -->", "\n");
	}

	return text;
}

/**
 * `<(script|style|svg|math).*?<\/\1>` with the `s` flag, without rescanning the rest of the
 * text from every unclosed element
 */
function preserveNewlines(text: string): string {
	let result = "";
	let last = 0;
	const unclosed = new Set<string>();
	for (const match of text.matchAll(PRESERVED_ELEMENT)) {
		const name = match[1]!;
		if (match.index < last || unclosed.has(name)) continue;
		const close = text.indexOf(`</${name}>`, match.index + 1 + name.length);
		if (close === -1) {
			unclosed.add(name);
			continue;
		}
		const end = close + name.length + 3;
		result +=
			text.slice(last, match.index) +
			text.slice(match.index, end).replaceAll("\n", "<WPPreserveNewline />");
		last = end;
	}
	return result + text.slice(last);
}

/**
 * `(?<!<br />)\s*\n` → `<br />\n`, one whitespace run at a time
 */
function newlinesToBreaks(text: string): string {
	return text.replace(WHITESPACE_RUN, (run: string, offset: number) => {
		const skip = text.slice(Math.max(0, offset - 6), offset) === "<br />" ? 1 : 0;
		const lastNewline = run.lastIndexOf("\n");
		if (lastNewline < skip) return run;
		return `${run.slice(0, skip)}<br />\n${run.slice(lastNewline + 1)}`;
	});
}

function trimNewlines(text: string): string {
	return trimCharacters(text, "\n");
}

function trimCharacters(text: string, characters: string): string {
	let start = 0;
	let end = text.length;
	while (start < end && characters.includes(text[start]!)) start++;
	while (end > start && characters.includes(text[end - 1]!)) end--;
	return text.slice(start, end);
}

/**
 * Port of WordPress `wp_replace_in_html_tags()` for one needle
 */
function replaceInHtmlTags(text: string, needle: string, replacement: string): string {
	const parts = text.split(HTML_SPLIT);
	for (let index = 1; index < parts.length; index += 2) {
		parts[index] = parts[index]!.replaceAll(needle, replacement);
	}
	return parts.join("");
}

/**
 * Port of WordPress `shortcode_unautop()` for the media shortcodes this module expands
 */
function shortcodeUnautop(text: string): string {
	const find = new Finder(text);
	let result = "";
	let last = 0;
	for (const match of text.matchAll(SHORTCODE_IN_PARAGRAPH)) {
		if (match.index < last) continue;
		const name = match[1]!;
		const start = match.index + match[0].length - name.length - 1;
		const openEnd = find.next("]", start);
		if (openEnd === -1) break;
		const candidates = [openEnd + 1];
		if (text[openEnd - 1] !== "/") {
			const close = find.next(`[/${name}]`, openEnd + 1);
			if (close !== -1) candidates.unshift(close + name.length + 3);
		}
		for (const end of candidates) {
			PARAGRAPH_END.lastIndex = end;
			if (PARAGRAPH_END.test(text)) {
				result += text.slice(last, match.index) + text.slice(start, end);
				last = PARAGRAPH_END.lastIndex;
				break;
			}
		}
	}
	return result + text.slice(last);
}

/**
 * `<p>(<li.+?)</p>` → `$1`, where `.` stops at a line break
 */
function unwrapListItems(text: string): string {
	const find = new Finder(text);
	let result = "";
	let last = 0;
	for (
		let start = text.indexOf("<p><li");
		start !== -1;
		start = text.indexOf("<p><li", start + 1)
	) {
		if (start < last) continue;
		const close = find.next("</p>", start + 7);
		if (close === -1) break;
		const newline = find.next("\n", start + 3);
		if (newline !== -1 && newline < close) continue;
		result += text.slice(last, start) + text.slice(start + 3, close);
		last = close + 4;
	}
	return result + text.slice(last);
}

/**
 * `indexOf` for positions that only move forward, so each needle scans the text once
 */
class Finder {
	private readonly found = new Map<string, number>();

	constructor(private readonly text: string) {}

	next(needle: string, from: number): number {
		const known = this.found.get(needle);
		if (known === -1 || (known !== undefined && known >= from)) return known;
		const index = this.text.indexOf(needle, from);
		this.found.set(needle, index);
		return index;
	}
}

function mediaShortcodes(text: string): string {
	const find = new Finder(text);
	let expanded = "";
	let last = 0;
	for (const match of text.matchAll(CAPTION_OPEN)) {
		if (match.index < last) continue;
		const close = find.next(`[/${match[1]}]`, match.index + match[0].length);
		if (close === -1) continue;
		const end = close + match[1]!.length + 3;
		if (text[match.index - 1] === "[" && text[end] === "]") {
			expanded += text.slice(last, match.index - 1) + text.slice(match.index, end);
			last = end + 1;
			continue;
		}
		expanded +=
			text.slice(last, match.index) +
			captionToHtml(
				shortcodeAttributes(match[2]!),
				text.slice(match.index + match[0].length, close),
			);
		last = end;
	}
	return (expanded + text.slice(last)).replace(
		EMBEDYT_SHORTCODE,
		(shortcode: string, open: string, url: string, close: string) =>
			open && close ? shortcode.slice(1, -1) : `${open}<iframe src="${url}"></iframe>${close}`,
	);
}

/**
 * Follows WordPress `img_caption_shortcode()`: the caption attribute wins over the text after
 * the image, and a shortcode without a caption shows only its content.
 */
function captionToHtml(attributes: Map<string, string>, content: string): string {
	let media = content;
	let caption = attributes.get("caption");
	if (caption === undefined) {
		const match = CAPTION_CONTENT.exec(content);
		if (match) {
			media = match[1]!;
			caption = phpTrim(match[2]!);
		}
	}
	if (!caption || (Number.parseInt(attributes.get("width") ?? "", 10) || 0) < 1) {
		return `<p>${media}</p>`;
	}
	return `<figure>${media}<figcaption>${caption}</figcaption></figure>`;
}
