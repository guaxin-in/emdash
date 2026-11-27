/**
 * What a WordPress media shortcode shows, carried through the HTML stage in a placeholder element.
 * The JSON escapes `&`, `<` and `>`, so the attribute holds no markup for the HTML patterns to trip on.
 */
export type ShortcodeMedia =
	| {
			kind: "gallery";
			columns: number;
			images: Array<{ url: string; alt: string; caption?: string }>;
	  }
	| { kind: "audio" | "video"; url: string; caption?: string }
	| { kind: "embed"; url: string };

export const SHORTCODE_MEDIA_TAG = "wp-shortcode-media";

const PLACEHOLDER_PATTERN = new RegExp(
	`<${SHORTCODE_MEDIA_TAG} data-media="([^"]*)"></${SHORTCODE_MEDIA_TAG}>`,
	"g",
);
const ONLY_PLACEHOLDERS_PATTERN = new RegExp(
	`^(?:\\s*<${SHORTCODE_MEDIA_TAG} data-media="[^"]*"></${SHORTCODE_MEDIA_TAG}>)+\\s*$`,
);

export function shortcodePlaceholder(media: ShortcodeMedia): string {
	const json = JSON.stringify(media)
		.replaceAll("&", "\\u0026")
		.replaceAll("<", "\\u003c")
		.replaceAll(">", "\\u003e")
		.replaceAll('"', "&quot;");
	return `<${SHORTCODE_MEDIA_TAG} data-media="${json}"></${SHORTCODE_MEDIA_TAG}>`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

const SCHEME_PATTERN = /^([a-z][a-z\d+.-]*):/i;

function isWebUrl(value: unknown): boolean {
	if (typeof value !== "string") return false;
	const scheme = SCHEME_PATTERN.exec(value.trim())?.[1]?.toLowerCase();
	return scheme === undefined || scheme === "http" || scheme === "https";
}

function hasCaption(value: Record<string, unknown>): boolean {
	return value.caption === undefined || typeof value.caption === "string";
}

function isShortcodeMedia(value: unknown): value is ShortcodeMedia {
	if (!isRecord(value)) return false;
	switch (value.kind) {
		case "gallery":
			return (
				typeof value.columns === "number" &&
				Array.isArray(value.images) &&
				value.images.every(
					(image) =>
						isRecord(image) &&
						isWebUrl(image.url) &&
						typeof image.alt === "string" &&
						hasCaption(image),
				)
			);
		case "audio":
		case "video":
			return isWebUrl(value.url) && hasCaption(value);
		case "embed":
			return isWebUrl(value.url);
		default:
			return false;
	}
}

export function readShortcodeMedia(value: string | undefined): ShortcodeMedia | undefined {
	if (!value) return undefined;
	try {
		const media: unknown = JSON.parse(value);
		return isShortcodeMedia(media) ? media : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The media of HTML that holds only shortcode placeholders, or undefined when it holds anything else
 */
export function onlyShortcodeMedia(html: string): ShortcodeMedia[] | undefined {
	if (!ONLY_PLACEHOLDERS_PATTERN.test(html)) return undefined;
	const media: ShortcodeMedia[] = [];
	for (const match of html.matchAll(PLACEHOLDER_PATTERN)) {
		const found = readShortcodeMedia(unescapeAttribute(match[1]!));
		if (!found) return undefined;
		media.push(found);
	}
	return media;
}

/**
 * Text and placeholders of HTML in document order
 */
export function splitShortcodeMedia(html: string): Array<string | ShortcodeMedia> {
	const parts: Array<string | ShortcodeMedia> = [];
	let last = 0;
	for (const match of html.matchAll(PLACEHOLDER_PATTERN)) {
		const media = readShortcodeMedia(unescapeAttribute(match[1]!));
		if (!media) continue;
		parts.push(html.slice(last, match.index), media);
		last = match.index + match[0].length;
	}
	parts.push(html.slice(last));
	return parts;
}

function unescapeAttribute(text: string): string {
	return text.replaceAll("&quot;", '"');
}
