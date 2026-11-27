/**
 * The media shortcodes WordPress core registers, expanded as `do_shortcode()` shows them.
 *
 * Ported from `gallery_shortcode()`, `wp_playlist_shortcode()`, `wp_audio_shortcode()`,
 * `wp_video_shortcode()` and `WP_Embed::shortcode()`. A playlist becomes one player per track,
 * with the track's title as its caption. A form that needs the post's attachments is left as it
 * is when they weren't given.
 */

import { decodeUrlEntities, extractText } from "./inline.js";
import { shortcodePlaceholder } from "./shortcode-media.js";
import type { WordPressAttachment, WordPressAttachments } from "./types.js";

const SHORTCODE_PATTERN =
	/\[(\[?)(gallery|playlist|audio|video|embed)(?![\w-])([^\]/]*(?:\/(?!\])[^\]/]*)*?)(?:(\/)\]|\](?:([^[]*(?:\[(?!\/\2\])[^[]*)*)\[\/\2\])?)(\]?)/g;
const MARKUP_PATTERN = /<!--[\s\S]*?(?:-->|$)|<[^>]*>?/g;
const SHORTCODE_ATTRIBUTE = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g;
const ID_SEPARATOR = /[\s,]+/;
const FILE_EXTENSION = /\.(\w+)$/;
const PHP_TRIM_CHARACTERS = " \t\n\r\0\v";

const AUDIO_EXTENSIONS = ["mp3", "ogg", "flac", "m4a", "wav"];
const VIDEO_EXTENSIONS = ["mp4", "m4v", "webm", "ogv", "flv"];
const YOUTUBE_PATTERN = /^https?:\/\/(?:www\.)?(?:youtube\.com\/watch|youtu\.be\/)/i;
const VIMEO_PATTERN = /^https?:\/\/(?:.+\.)?vimeo\.com\/.*/i;

/**
 * Services WordPress core embeds with oEmbed that the CMS embed block also shows
 */
const EMBED_PROVIDERS = [
	YOUTUBE_PATTERN,
	/^https?:\/\/(?:www\.)?youtube\.com\/(?:shorts|embed|playlist|live)\//i,
	VIMEO_PATTERN,
	/^https?:\/\/(?:www\.|mobile\.)?(?:twitter|x)\.com\/\w{1,15}\/status(?:es)?\/\d+/i,
	/^https?:\/\/(?:www\.)?tiktok\.com\/.*\/video\/\d+/i,
	/^https?:\/\/(?:open|play)\.spotify\.com\//i,
	/^https?:\/\/(?:www\.)?soundcloud\.com\//i,
];

export function phpTrim(text: string): string {
	let start = 0;
	let end = text.length;
	while (start < end && PHP_TRIM_CHARACTERS.includes(text[start]!)) start++;
	while (end > start && PHP_TRIM_CHARACTERS.includes(text[end - 1]!)) end--;
	return text.slice(start, end);
}

export function shortcodeAttributes(text: string): Map<string, string> {
	const attributes = new Map<string, string>();
	for (const match of text.matchAll(SHORTCODE_ATTRIBUTE)) {
		attributes.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
	}
	return attributes;
}

/**
 * Replace each media shortcode outside tags and comments with what WordPress shows for it:
 * a placeholder for a gallery, player or embed, a link, nothing, or the escaped text.
 */
export function expandMediaShortcodes(text: string, attachments?: WordPressAttachments): string {
	if (!text.includes("[")) return text;
	const markup = Array.from(text.matchAll(MARKUP_PATTERN), (match) => ({
		start: match.index,
		end: match.index + match[0].length,
	}));
	const inMarkup = (index: number) =>
		markup.some((range) => range.start < index && index < range.end);

	let expanded = "";
	let last = 0;
	SHORTCODE_PATTERN.lastIndex = 0;
	for (let match = SHORTCODE_PATTERN.exec(text); match; match = SHORTCODE_PATTERN.exec(text)) {
		if (inMarkup(match.index)) {
			SHORTCODE_PATTERN.lastIndex = match.index + 1;
			continue;
		}
		const output = shortcodeOutput(match, attachments);
		if (output === undefined) continue;
		expanded += text.slice(last, match.index) + output;
		last = match.index + match[0].length;
	}
	return last === 0 ? text : expanded + text.slice(last);
}

function shortcodeOutput(
	match: RegExpExecArray,
	attachments: WordPressAttachments | undefined,
): string | undefined {
	const [whole, open = "", name = "", rawAttributes = "", , content, close = ""] = match;
	const attributes = new Map(
		Array.from(shortcodeAttributes(rawAttributes), ([key, value]) => [
			key,
			decodeUrlEntities(value),
		]),
	);

	if (open && close) return whole.slice(1, -1);
	if ((name === "gallery" || name === "playlist") && !attachments) return undefined;

	let output: string | undefined;
	switch (name) {
		case "gallery":
			output = gallery(attributes, attachments!);
			break;
		case "playlist":
			output = playlist(attributes, attachments!);
			break;
		case "audio":
		case "video":
			output = player(name, attributes, attachments);
			break;
		case "embed":
			output = embed(decodeUrlEntities(phpTrim(content ?? "")) || attributes.get("src") || "");
			break;
	}
	return output === undefined ? undefined : open + output + close;
}

/**
 * The attachments a post's media shortcodes can show: the IDs they name, and the posts whose
 * own attachments they show
 */
export function shortcodeAttachmentNeeds(
	content: string,
	post: number,
): { ids: number[]; parents: number[] } {
	const ids = new Set<number>();
	const parents = new Set<number>();
	for (const match of content.matchAll(SHORTCODE_PATTERN)) {
		const [, open, name, rawAttributes = "", , , close] = match;
		if (open && close) continue;
		const attributes = shortcodeAttributes(rawAttributes);
		if (name === "gallery" || name === "playlist") {
			const listed = listedAttribute(attributes);
			if (listed !== undefined) {
				for (const id of idList(listed)) ids.add(id);
			} else {
				parents.add(Number.parseInt(attributes.get("id") ?? "", 10) || post);
			}
		} else if (
			(name === "audio" || name === "video") &&
			!attributes.get("src") &&
			!extensionFile(name, attributes)
		) {
			parents.add(post);
		}
	}
	return { ids: [...ids], parents: [...parents] };
}

function gallery(attributes: Map<string, string>, attachments: WordPressAttachments): string {
	const images = pickAttachments(attributes, attachments, isImage);
	if (images.length === 0) return "";

	const columns = Number.parseInt(attributes.get("columns") ?? "", 10);
	return shortcodePlaceholder({
		kind: "gallery",
		columns: columns > 0 ? columns : 3,
		images: images.map(([, media]) => {
			const caption = phpTrim(extractText(media.caption ?? ""));
			return {
				url: media.url,
				alt: phpTrim(extractText(media.alt ?? "")),
				...(caption ? { caption } : {}),
			};
		}),
	});
}

function playlist(attributes: Map<string, string>, attachments: WordPressAttachments): string {
	const kind = (attributes.get("type") ?? "audio") === "audio" ? "audio" : "video";
	const tracks = pickAttachments(
		attributes,
		attachments,
		(media): media is WordPressAttachment => !!media?.mimeType?.startsWith(`${kind}/`),
	);
	return tracks
		.map(([, media]) => {
			const caption = phpTrim(extractText(media.title ?? ""));
			return shortcodePlaceholder({ kind, url: media.url, ...(caption ? { caption } : {}) });
		})
		.join("");
}

/**
 * The attachments a gallery or playlist shows, picked and ordered as WordPress does
 */
function pickAttachments(
	attributes: Map<string, string>,
	attachments: WordPressAttachments,
	accepts: (media: WordPressAttachment | undefined) => media is WordPressAttachment,
): Array<[number, WordPressAttachment]> {
	const listed = listedAttribute(attributes);
	const include = idList(listed);
	let orderby = attributes.get("orderby") ?? "menu_order ID";
	if (attributes.get("ids") && !attributes.get("orderby")) orderby = "post__in";
	const descending = (attributes.get("order") ?? "ASC").toUpperCase() !== "ASC";
	const parent = Number.parseInt(attributes.get("id") ?? "", 10) || attachments.post;
	const exclude = new Set(idList(attributes.get("exclude")));

	const picked: Array<[number, WordPressAttachment]> =
		listed !== undefined
			? include.flatMap((id) => {
					const media = attachments.media[String(id)];
					return accepts(media) ? [[id, media] as [number, WordPressAttachment]] : [];
				})
			: Object.entries(attachments.media).flatMap(([key, media]) => {
					const id = Number(key);
					return accepts(media) && media.parent === parent && !exclude.has(id)
						? [[id, media] as [number, WordPressAttachment]]
						: [];
				});

	return orderby.split(" ").includes("post__in")
		? picked
		: sortAttachments(picked, orderby, descending);
}

function isImage(media: WordPressAttachment | undefined): media is WordPressAttachment {
	return (
		media !== undefined && (media.mediaType === "image" || !!media.mimeType?.startsWith("image/"))
	);
}

function sortAttachments(
	picked: Array<[number, WordPressAttachment]>,
	orderby: string,
	descending: boolean,
): Array<[number, WordPressAttachment]> {
	const keys = orderby.split(" ").filter((key) => key in COMPARE);
	const order = keys.length > 0 ? keys : ["date"];
	const direction = descending ? -1 : 1;
	return picked.toSorted((left, right) => {
		for (const key of order) {
			const result = COMPARE[key]!(left, right);
			if (result !== 0) return result * direction;
		}
		return 0;
	});
}

type Compare = (
	left: [number, WordPressAttachment],
	right: [number, WordPressAttachment],
) => number;

const byId: Compare = ([left], [right]) => left - right;
const byTitle: Compare = ([, left], [, right]) =>
	(left.title ?? "").localeCompare(right.title ?? "", undefined, { sensitivity: "base" });
const byDate: Compare = ([, left], [, right]) => (left.date ?? "").localeCompare(right.date ?? "");
const unordered: Compare = () => 0;

const COMPARE: Record<string, Compare> = {
	ID: byId,
	title: byTitle,
	post_title: byTitle,
	date: byDate,
	post_date: byDate,
	menu_order: unordered,
	rand: unordered,
};

function player(
	name: "audio" | "video",
	attributes: Map<string, string>,
	attachments: WordPressAttachments | undefined,
): string | undefined {
	const extensions = name === "audio" ? AUDIO_EXTENSIONS : VIDEO_EXTENSIONS;
	const src = attributes.get("src");

	if (src) {
		if (name === "video" && (YOUTUBE_PATTERN.test(src) || VIMEO_PATTERN.test(src))) {
			return shortcodePlaceholder({ kind: "embed", url: src });
		}
		return extensions.includes(fileExtension(src))
			? shortcodePlaceholder({ kind: name, url: src })
			: link(src);
	}

	const file = extensionFile(name, attributes);
	if (file) return shortcodePlaceholder({ kind: name, url: file });

	if (!attachments) return undefined;
	const attached = Object.entries(attachments.media)
		.filter(
			([, media]) => media.parent === attachments.post && !!media.mimeType?.startsWith(`${name}/`),
		)
		.toSorted(([left], [right]) => Number(left) - Number(right))[0];
	return attached ? shortcodePlaceholder({ kind: name, url: attached[1].url }) : "";
}

function extensionFile(name: "audio" | "video", attributes: Map<string, string>) {
	const extensions = name === "audio" ? AUDIO_EXTENSIONS : VIDEO_EXTENSIONS;
	for (const extension of extensions) {
		const file = attributes.get(extension);
		if (file && fileExtension(file) === extension) return file;
	}
	return undefined;
}

function embed(url: string): string {
	if (!url) return "";
	const extension = fileExtension(url);
	if (AUDIO_EXTENSIONS.includes(extension)) return shortcodePlaceholder({ kind: "audio", url });
	if (VIDEO_EXTENSIONS.includes(extension)) return shortcodePlaceholder({ kind: "video", url });
	return EMBED_PROVIDERS.some((pattern) => pattern.test(url))
		? shortcodePlaceholder({ kind: "embed", url })
		: link(url);
}

function fileExtension(url: string): string {
	return FILE_EXTENSION.exec(url)?.[1]?.toLowerCase() ?? "";
}

function link(url: string): string {
	const escaped = url
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
	return `<a href="${escaped}">${escaped}</a>`;
}

function listedAttribute(attributes: Map<string, string>): string | undefined {
	return attributes.get("ids") || attributes.get("include") || undefined;
}

function idList(value: string | undefined): number[] {
	const ids = (value ?? "")
		.split(ID_SEPARATOR)
		.map((id) => Number.parseInt(id, 10))
		.filter((id) => Number.isInteger(id) && id > 0);
	return [...new Set(ids)];
}
