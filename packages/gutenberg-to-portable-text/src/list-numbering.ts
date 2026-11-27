const MAX_LIST_START = 2_147_483_647;

const DIGITS_PATTERN = /^\d+$/;

const OL_TAG_PATTERN = /^\s*<ol\b[^>]*>?/i;

const QUOTED_VALUE_PATTERN = /"[^"]*"|'[^']*'/g;

const REVERSED_PATTERN = /\sreversed(?:[\s=>/]|$)/i;

const START_NAME_PATTERN = /\sstart\s*=/i;

const START_PATTERN = /^\sstart\s*=\s*["']?\s*(\d+)/i;

/**
 * The list fields EmDash reads to keep an ordered list apart from the one next to it and to
 * number it from somewhere other than 1
 */
export interface ListNumbering {
	listId: string;
	listStart?: number;
}

/**
 * The numbering of one ordered list. A list that counts down, which EmDash can't show, or starts
 * at a number EmDash can't show is numbered from 1.
 */
export function listNumbering(
	start: unknown,
	reversed: unknown,
	generateKey: () => string,
): ListNumbering {
	const listId = `wordpress:${generateKey()}`;
	const value =
		typeof start === "string" && DIGITS_PATTERN.test(start.trim()) ? Number(start) : start;
	const shown =
		reversed !== true &&
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= 2 &&
		value <= MAX_LIST_START;
	return shown ? { listId, listStart: value } : { listId };
}

/**
 * The `start` attribute of the `<ol>` tag the HTML opens with
 */
export function olStart(html: string): string | undefined {
	const tag = html.match(OL_TAG_PATTERN)?.[0] ?? "";
	const at = attributesOnly(tag).search(START_NAME_PATTERN);
	return at === -1 ? undefined : tag.slice(at).match(START_PATTERN)?.[1];
}

/**
 * Whether the `<ol>` tag the HTML opens with counts down
 */
export function olReversed(html: string): boolean {
	const tag = html.match(OL_TAG_PATTERN)?.[0] ?? "";
	return REVERSED_PATTERN.test(attributesOnly(tag));
}

function attributesOnly(tag: string): string {
	return tag.replace(QUOTED_VALUE_PATTERN, (value) => " ".repeat(value.length));
}
