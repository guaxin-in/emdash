import { describe, expect, it } from "vitest";

import {
	buildBaseUrlMap,
	findMatchingUrl,
	rewriteStringUrls,
} from "../../../src/astro/routes/api/import/wordpress/rewrite-url-helpers.js";

const REGEX_SPECIAL_CHARS = /[.*+?^${}()|[\]\\]/g;
const BASE_URL_EXTENSION = /^(.+)(\.[^./?#]+)$/;
const QUERY_BEFORE_FRAGMENT = /^[^#]*\?/;
const URL_END = `(?=$|["'\\s<>)\\],;:!?]|\\.(?=$|["'\\s<>)\\]]))`;

function carriesQuery(url: string): boolean {
	return QUERY_BEFORE_FRAGMENT.test(url);
}

function escapeRegExp(string: string): string {
	return string.replace(REGEX_SPECIAL_CHARS, "\\$&");
}

function buildBaseUrlMatchRegex(baseUrl: string): RegExp {
	const extensionMatch = BASE_URL_EXTENSION.exec(baseUrl);
	const basePattern = extensionMatch
		? `${escapeRegExp(extensionMatch[1])}(?:-\\d+x\\d+)?${escapeRegExp(extensionMatch[2])}`
		: escapeRegExp(baseUrl);

	return new RegExp(`${basePattern}(\\?[^"'\\s]*)?${URL_END}`, "g");
}

function legacyRewriteStringUrls(
	value: string,
	exactMap: Record<string, string>,
	baseMap: Map<string, string>,
): { newValue: string; changed: boolean; urlsRewritten: number } {
	let newValue = value;
	let changed = false;
	let urlsRewritten = 0;

	for (const [oldUrl, newUrl] of Object.entries(exactMap)) {
		if (!newValue.includes(oldUrl)) continue;
		const replaced = carriesQuery(oldUrl)
			? newValue.replace(new RegExp(`${escapeRegExp(oldUrl)}${URL_END}`, "g"), () => newUrl)
			: newValue.split(oldUrl).join(newUrl);
		if (replaced === newValue) continue;
		newValue = replaced;
		changed = true;
		urlsRewritten++;
	}

	for (const [baseUrl, newUrl] of baseMap.entries()) {
		const regex = buildBaseUrlMatchRegex(baseUrl);
		const matches = newValue.match(regex);
		if (matches) {
			for (const match of matches) {
				if (!exactMap[match]) {
					newValue = newValue.split(match).join(newUrl);
					changed = true;
					urlsRewritten++;
				}
			}
		}
	}

	return { newValue, changed, urlsRewritten };
}

const site = "https://wp.example.com/wp-content/uploads/2020/01";

function withVariants(map: Record<string, string>): Record<string, string> {
	const all = { ...map };
	for (const [oldUrl, newUrl] of Object.entries(map)) {
		const rest = oldUrl.replace(/^https?:\/\/(?:www\.)?wp\.example\.com/, "");
		for (const prefix of ["https://", "http://", "https://www.", "http://www."]) {
			all[`${prefix}wp.example.com${rest}`] ??= newUrl;
		}
	}
	return all;
}

const urlMap = withVariants({
	[`${site}/a.jpg`]: "/_emdash/api/media/file/A.webp",
	[`${site}/b-scaled.jpg`]: "/_emdash/api/media/file/B.webp",
	[`${site}/caf%C3%A9.png`]: "/_emdash/api/media/file/C.webp",
	[`${site}/doc.pdf`]: "/_emdash/api/media/file/D.pdf",
	[`${site}/foto(1).jpg`]: "/_emdash/api/media/file/G.webp",
	["https://wp.example.com/?attachment_id=7"]: "/_emdash/api/media/file/E.webp",
	[`${site}/folder/`]: "/_emdash/api/media/file/F.webp",
});

const texts = [
	"",
	"no address at all, just a.jpg as a word",
	`<img src="${site}/a.jpg" alt=""><img src="${site}/a.jpg">`,
	`<img src="${site}/a-300x200.jpg"> and ${site}/a-1024x768.jpg.`,
	`<a href="${site}/a.jpg?x=1&amp;y=2#top">x</a> ${site}/a.jpg#top ${site}/a.jpg.webp`,
	`share: https://www.facebook.com/sharer.php?u=${site}/a-300x200.jpg&amp;d=x`,
	`<img src="http://wp.example.com/wp-content/uploads/2020/01/b-1024x768.jpg"> ${site}/b.jpg`,
	`HTTPS://WP.EXAMPLE.COM/wp-content/uploads/2020/01/a-300x200.jpg ${site}/café-300x200.png ${site}/caf%C3%A9-300x200.png`,
	`<a href=${site}/a-300x200.jpg?v=1>text</a> more`,
	"see https://wp.example.com/?attachment_id=7 and https://wp.example.com/?attachment_id=71",
	`${site}/folder/ ${site}/doc.pdf, ${site}/doc-1.pdf`,
	`srcset="${site}/a-300x200.jpg 300w, ${site}/a-1024x768.jpg 1024w"`,
];

describe("rewriteStringUrls with the file index", () => {
	const baseMap = buildBaseUrlMap(urlMap);

	it.each(texts.map((text, index) => [index, text]))(
		"gives the same text and count as before (case %i)",
		(_index, text) => {
			expect(rewriteStringUrls(text, urlMap, baseMap)).toEqual(
				legacyRewriteStringUrls(text, urlMap, baseMap),
			);
		},
	);

	it("gives the same result as before on 5,000 mixed texts", () => {
		const pieces = [
			`${site}/a.jpg`,
			`${site}/a-300x200.jpg`,
			`http://www.wp.example.com/wp-content/uploads/2020/01/a.jpg`,
			`${site}/b-scaled-1024x768.jpg`,
			`${site}/b.jpg`,
			`${site}/caf%C3%A9.png`,
			`${site}/café.png`,
			`${site}/doc.pdf`,
			`${site}/foto(1).jpg`,
			`${site}/foto(1)-300x200.jpg`,
			`${site}/A.JPG`,
			`${site}/a.jpg.webp`,
			"https://wp.example.com/?attachment_id=7",
			"https://wp.example.com/?attachment_id=70",
			`${site}/folder/`,
			"https://other.example.com/wp-content/uploads/2020/01/a.jpg",
			"?v=2",
			"&amp;x=1",
			"#frag",
			".",
			",",
			")",
			" ",
			'"',
			"'",
			"<br>",
			"texto",
			"/",
			":",
		];
		let seed = 7;
		const next = () => {
			seed = (seed * 48271) % 2147483647;
			return seed;
		};
		for (let round = 0; round < 5000; round++) {
			const text = Array.from(
				{ length: 1 + (next() % 8) },
				() => pieces[next() % pieces.length],
			).join("");
			expect(rewriteStringUrls(text, urlMap, baseMap), text).toEqual(
				legacyRewriteStringUrls(text, urlMap, baseMap),
			);
		}
	});

	it("rewrites 100 text fields against 5,000 media in under a second, cold", () => {
		const media: Record<string, string> = {};
		for (let index = 0; index < 5000; index++) {
			media[`${site}/foto-${index}.jpg`] = `/_emdash/api/media/file/${index}.webp`;
		}
		const big = withVariants(media);
		const bigBase = buildBaseUrlMap(big);
		const field = (index: number) =>
			`<p>${"Parágrafo sobre cachorros. ".repeat(40)}</p><img src="${site}/foto-${index}-1024x768.jpg">`;

		const started = performance.now();
		for (let index = 0; index < 100; index++) {
			const result = rewriteStringUrls(field(index), big, bigBase);
			expect(result.newValue).toContain(`/_emdash/api/media/file/${index}.webp`);
		}
		expect(performance.now() - started).toBeLessThan(1000);
	});
});

describe("the index cache", () => {
	it("uses the exact map it is given, even with the same base map", () => {
		const first = { [`${site}/a.jpg`]: "/_emdash/api/media/file/A.webp" };
		const baseMap = buildBaseUrlMap(first);
		rewriteStringUrls("x", first, baseMap);
		const second = {
			...first,
			"https://wp.example.com/?attachment_id=9": "/_emdash/api/media/file/Z.webp",
		};
		expect(
			rewriteStringUrls("https://wp.example.com/?attachment_id=9", second, baseMap).newValue,
		).toBe("/_emdash/api/media/file/Z.webp");
	});
});

describe("addresses without a scheme", () => {
	const map = {
		[`${site}/a.jpg`]: "/_emdash/api/media/file/A.webp",
		"//wp.example.com/wp-content/uploads/2020/01/a.jpg": "/_emdash/api/media/file/A.webp",
		"/wp-content/uploads/2020/01/a.jpg": "/_emdash/api/media/file/A.webp",
	};
	const baseMap = buildBaseUrlMap(map);

	it("rewrites a relative or protocol-relative address where it starts", () => {
		expect(
			rewriteStringUrls(
				'<img src="/wp-content/uploads/2020/01/a-300x200.jpg"> <img src="//wp.example.com/wp-content/uploads/2020/01/a.jpg">',
				map,
				baseMap,
			).newValue,
		).toBe('<img src="/_emdash/api/media/file/A.webp"> <img src="/_emdash/api/media/file/A.webp">');
	});

	it("leaves the same path on another site alone", () => {
		const text = '<img src="https://cdn.other.com/wp-content/uploads/2020/01/a.jpg">';
		expect(rewriteStringUrls(text, map, baseMap)).toEqual({
			newValue: text,
			changed: false,
			urlsRewritten: 0,
		});
	});

	it("finds a whole relative field value", () => {
		expect(findMatchingUrl("/wp-content/uploads/2020/01/a-1024x768.jpg", map, baseMap)).toBe(
			"/_emdash/api/media/file/A.webp",
		);
	});
});
