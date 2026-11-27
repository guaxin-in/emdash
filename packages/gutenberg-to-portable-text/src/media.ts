import type { InlineMedia, InlineSegment } from "./inline.js";
import type { ShortcodeMedia } from "./shortcode-media.js";
import { detectProvider } from "./transformers/embed.js";
import type { PortableTextBlock, PortableTextMarkDef, PortableTextSpan } from "./types.js";

/**
 * The block an image or iframe found inside text becomes. An iframe whose address can't be
 * read keeps its HTML.
 */
export function mediaBlock(media: InlineMedia, generateKey: () => string): PortableTextBlock {
	if (media.kind === "shortcode") {
		return shortcodeMediaBlock(media.media, generateKey);
	}
	if (media.kind === "image") {
		return {
			_type: "image",
			_key: generateKey(),
			asset: { _type: "reference", _ref: media.src, url: media.src },
			alt: media.alt,
			...(media.caption ? { caption: media.caption } : {}),
			...(media.link ? { link: media.link } : {}),
		};
	}
	if (!media.src) {
		const html = media.caption
			? `<figure>${media.html}<figcaption>${escapeHtml(media.caption)}</figcaption></figure>`
			: media.html;
		return { _type: "htmlBlock", _key: generateKey(), html };
	}
	return {
		_type: "embed",
		_key: generateKey(),
		url: media.src,
		provider: detectProvider(media.src),
		html: media.html,
		...(media.caption ? { caption: media.caption } : {}),
	};
}

function escapeHtml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Blocks for text split around its media, in document order
 */
export function segmentBlocks(
	segments: InlineSegment[],
	generateKey: () => string,
	textBlock: (children: PortableTextSpan[], markDefs: PortableTextMarkDef[]) => PortableTextBlock,
): PortableTextBlock[] {
	return segments.map((segment) =>
		"media" in segment
			? mediaBlock(segment.media, generateKey)
			: textBlock(segment.children, segment.markDefs),
	);
}

/**
 * The block a WordPress media shortcode shows
 */
export function shortcodeMediaBlock(
	media: ShortcodeMedia,
	generateKey: () => string,
): PortableTextBlock {
	if (media.kind === "gallery") {
		return {
			_type: "gallery",
			_key: generateKey(),
			images: media.images.map((image) => ({
				_type: "image" as const,
				_key: generateKey(),
				asset: { _type: "reference" as const, _ref: image.url, url: image.url },
				alt: image.alt,
				...(image.caption ? { caption: image.caption } : {}),
			})),
			columns: media.columns,
		};
	}
	return {
		_type: "embed",
		_key: generateKey(),
		url: media.url,
		provider: media.kind === "embed" ? detectProvider(media.url) : media.kind,
		...(media.kind !== "embed" && media.caption ? { caption: media.caption } : {}),
	};
}
