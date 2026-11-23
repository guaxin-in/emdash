import type { PortableTextBlock } from "@emdash-cms/gutenberg-to-portable-text";
import { describe, expect, it } from "vitest";

import {
	buildBaseUrlMap,
	extractMediaUrl,
	findMatchingUrl,
	getBaseUrl,
	rewritePortableTextUrls,
	rewriteStringUrls,
} from "../../../src/astro/routes/api/import/wordpress/rewrite-url-helpers.js";
import { relativizeContentLinks } from "../../../src/import/utils.js";

describe("WordPress import URL rewriting", () => {
	const oldOriginalUrl = "https://example.com/wp-content/uploads/2026/01/hero.jpg";
	const oldVariantUrl = "https://example.com/wp-content/uploads/2026/01/hero-1024x695.jpg";
	const newUrl = "/_emdash/media/file/imported/hero.jpg";
	const urlMap = { [oldOriginalUrl]: newUrl };

	it("strips query strings for base matching without changing filenames", () => {
		expect(getBaseUrl(`${oldVariantUrl}?w=1024`)).toBe(oldVariantUrl);
	});

	it("matches Portable Text image asset URLs that use a WordPress size suffix", () => {
		const baseMap = buildBaseUrlMap(urlMap);
		const blocks = [
			{
				_type: "image",
				asset: {
					_type: "reference",
					_ref: oldVariantUrl,
					url: oldVariantUrl,
				},
			},
		];

		const result = rewritePortableTextUrls(blocks, urlMap, baseMap);

		expect(result).toEqual({ changed: true, urlsRewritten: 1 });
		expect(blocks[0]?.asset?.url).toBe(newUrl);
		expect(blocks[0]?.asset?._ref).toBe(newUrl);
	});

	it("matches string URLs that use a WordPress size suffix", () => {
		const baseMap = buildBaseUrlMap(urlMap);
		const result = rewriteStringUrls(
			`<img src="${oldVariantUrl}?resize=1024,695" alt="Hero">`,
			urlMap,
			baseMap,
		);

		expect(result).toEqual({
			newValue: `<img src="${newUrl}" alt="Hero">`,
			changed: true,
			urlsRewritten: 1,
		});
	});

	it("matches unquoted image URLs followed by a closing tag delimiter", () => {
		const baseMap = buildBaseUrlMap(urlMap);
		const result = rewriteStringUrls(`<img src=${oldVariantUrl}>`, urlMap, baseMap);

		expect(result).toEqual({
			newValue: `<img src=${newUrl}>`,
			changed: true,
			urlsRewritten: 1,
		});
	});

	it("keeps exact matching for original attachment URLs", () => {
		const baseMap = buildBaseUrlMap(urlMap);

		expect(findMatchingUrl(oldOriginalUrl, urlMap, baseMap)).toBe(newUrl);
	});

	it("preserves dimension-named original attachment URLs while matching their variants", () => {
		const dimensionNamedOriginal =
			"https://example.com/wp-content/uploads/2026/01/banner-300x250.jpg";
		const dimensionNamedVariant =
			"https://example.com/wp-content/uploads/2026/01/banner-300x250-150x125.jpg";
		const importedUrl = "/_emdash/media/file/imported/banner-300x250.jpg";
		const exactMap = { [dimensionNamedOriginal]: importedUrl };
		const baseMap = buildBaseUrlMap(exactMap);

		expect(findMatchingUrl(dimensionNamedVariant, exactMap, baseMap)).toBe(importedUrl);
	});

	it("does not rewrite URL prefixes inside longer filenames", () => {
		const baseMap = buildBaseUrlMap(urlMap);
		const value = `<img src="${oldVariantUrl}.webp" alt="Hero">`;

		expect(rewriteStringUrls(value, urlMap, baseMap)).toEqual({
			newValue: value,
			changed: false,
			urlsRewritten: 0,
		});
	});

	it("rewrites bare variant URLs followed by prose punctuation", () => {
		const baseMap = buildBaseUrlMap(urlMap);

		expect(rewriteStringUrls(`Image: ${oldVariantUrl}, next`, urlMap, baseMap)).toEqual({
			newValue: `Image: ${newUrl}, next`,
			changed: true,
			urlsRewritten: 1,
		});

		expect(rewriteStringUrls(`Image: ${oldVariantUrl}.`, urlMap, baseMap)).toEqual({
			newValue: `Image: ${newUrl}.`,
			changed: true,
			urlsRewritten: 1,
		});
	});

	it("rewrites a legacy string image link", () => {
		const baseMap = buildBaseUrlMap(urlMap);
		const blocks = [
			{
				_type: "image",
				asset: { _type: "reference", _ref: "/already/local.jpg", url: "/already/local.jpg" },
				link: oldVariantUrl,
			},
		];

		const result = rewritePortableTextUrls(blocks, urlMap, baseMap);

		expect(result).toEqual({ changed: true, urlsRewritten: 1 });
		expect(blocks[0]?.link).toBe(newUrl);
	});

	it("rewrites an object image link in place and keeps its blank flag", () => {
		const baseMap = buildBaseUrlMap(urlMap);
		const blocks = [
			{
				_type: "image",
				asset: { _type: "reference", _ref: "/already/local.jpg", url: "/already/local.jpg" },
				link: { href: oldVariantUrl, blank: true },
			},
		];

		const result = rewritePortableTextUrls(blocks, urlMap, baseMap);

		expect(result).toEqual({ changed: true, urlsRewritten: 1 });
		expect(blocks[0]?.link).toEqual({ href: newUrl, blank: true });
	});

	it("rewrites media URLs outside image blocks", () => {
		const pdf = "https://example.com/wp-content/uploads/2026/01/report.pdf";
		const mp3 = "https://example.com/wp-content/uploads/2026/01/song.mp3";
		const map = {
			...urlMap,
			[pdf]: "/_emdash/media/file/imported/report.pdf",
			[mp3]: "/_emdash/media/file/imported/song.mp3",
		};
		const link = (href: string) => ({ _type: "link", _key: "l", href });
		const blocks = [
			{ _type: "block", markDefs: [link(pdf), link("https://example.com/about/")] },
			{
				_type: "table",
				rows: [{ cells: [{ markDefs: [link(pdf)] }] }],
			},
			{
				_type: "cover",
				backgroundImage: oldVariantUrl,
				content: [{ _type: "block", markDefs: [link(pdf)] }],
			},
			{ _type: "file", url: pdf },
			{ _type: "embed", url: mp3, html: `<audio controls src="${mp3}"></audio>` },
			{ _type: "htmlBlock", html: `<a href="${pdf}">Report</a>` },
			{ _type: "button", url: pdf },
			{ _type: "buttons", buttons: [{ _type: "button", url: pdf }] },
		];

		const result = rewritePortableTextUrls(blocks, map, buildBaseUrlMap(map));

		expect(result).toEqual({ changed: true, urlsRewritten: 9 });
		expect(JSON.stringify(blocks)).not.toContain("wp-content");
		expect(blocks[0]).toMatchObject({
			markDefs: [{ href: map[pdf] }, { href: "https://example.com/about/" }],
		});
		expect(blocks[2]).toMatchObject({ backgroundImage: newUrl });
		expect(blocks[4]).toMatchObject({
			url: map[mp3],
			html: `<audio controls src="${map[mp3]}"></audio>`,
		});
	});
	it("rewrites upload links that survived link relativization", () => {
		const pdf = "https://example.com/wp-content/uploads/2026/01/report.pdf";
		const map = { [pdf]: "/_emdash/media/file/imported/report.pdf" };
		const blocks: PortableTextBlock[] = [
			{ _type: "htmlBlock", _key: "h", html: `<a href="${pdf}">Report</a>` },
			{
				_type: "columns",
				_key: "c",
				columns: [
					{
						_type: "column",
						_key: "co",
						content: [
							{
								_type: "buttons",
								_key: "b",
								buttons: [{ _type: "button", _key: "bt", text: "PDF", url: pdf }],
							},
						],
					},
				],
			},
		];

		relativizeContentLinks(blocks, "https://example.com");
		rewritePortableTextUrls(blocks, map, buildBaseUrlMap(map));

		expect(JSON.stringify(blocks)).not.toContain("wp-content");
	});
});

describe("WordPress scaled originals", () => {
	const uploads = "https://example.com/wp-content/uploads/2026/01";
	const scaled = `${uploads}/photo-scaled.jpg`;
	const sizeCopy = `${uploads}/photo-1024x768.jpg`;
	const newUrl = "/_emdash/api/media/file/photo.jpg";
	const urlMap = { [scaled]: newUrl };

	it("rewrites a size copy of a scaled original in an image block", () => {
		const blocks: PortableTextBlock[] = [
			{ _type: "image", _key: "i", asset: { _type: "reference", _ref: sizeCopy, url: sizeCopy } },
		];

		const result = rewritePortableTextUrls(blocks, urlMap, buildBaseUrlMap(urlMap));

		expect(result).toEqual({ changed: true, urlsRewritten: 1 });
		expect(blocks[0]?.asset).toMatchObject({ url: newUrl, _ref: newUrl });
	});

	it("rewrites a size copy of a scaled original in a media field", () => {
		const value = JSON.stringify({ provider: "external", id: "", src: sizeCopy });

		expect(findMatchingUrl(extractMediaUrl(value), urlMap, buildBaseUrlMap(urlMap))).toBe(newUrl);
	});

	it("rewrites size copies and the unscaled name of a scaled original in HTML", () => {
		const html = `<img src="${sizeCopy}"><a href="${uploads}/photo.jpg">full</a><img src="${uploads}/photo-scaled-300x200.jpg">`;

		const result = rewriteStringUrls(html, urlMap, buildBaseUrlMap(urlMap));

		expect(result.newValue).toBe(
			`<img src="${newUrl}"><a href="${newUrl}">full</a><img src="${newUrl}">`,
		);
	});

	it("leaves a different file that shares the name prefix untouched", () => {
		const other = `${uploads}/photo-other-1024x768.jpg`;
		const baseMap = buildBaseUrlMap(urlMap);

		expect(findMatchingUrl(other, urlMap, baseMap)).toBeNull();
		expect(rewriteStringUrls(`<img src="${other}">`, urlMap, baseMap).changed).toBe(false);
	});

	it("keeps the mapping of an unscaled attachment with the same name", () => {
		const unscaledUrl = "/_emdash/api/media/file/other-photo.jpg";
		for (const map of [
			{ [`${uploads}/photo.jpg`]: unscaledUrl, ...urlMap },
			{ ...urlMap, [`${uploads}/photo.jpg`]: unscaledUrl },
		]) {
			const baseMap = buildBaseUrlMap(map);
			expect(findMatchingUrl(sizeCopy, map, baseMap)).toBe(unscaledUrl);
			expect(findMatchingUrl(scaled, map, baseMap)).toBe(newUrl);
			expect(rewriteStringUrls(`<img src="${sizeCopy}">`, map, baseMap).newValue).toBe(
				`<img src="${unscaledUrl}">`,
			);
		}
	});
});

describe("WordPress rotated and edited originals", () => {
	const uploads = "https://example.com/wp-content/uploads/2026/01";
	const rotated = `${uploads}/photo-rotated.jpg`;
	const sizeCopy = `${uploads}/photo-1024x768.jpg`;
	const newUrl = "/_emdash/api/media/file/photo.jpg";
	const urlMap = { [rotated]: newUrl };

	it("rewrites a size copy of a rotated original in an image block", () => {
		const blocks: PortableTextBlock[] = [
			{ _type: "image", _key: "i", asset: { _type: "reference", _ref: sizeCopy, url: sizeCopy } },
		];

		const result = rewritePortableTextUrls(blocks, urlMap, buildBaseUrlMap(urlMap));

		expect(result).toEqual({ changed: true, urlsRewritten: 1 });
		expect(blocks[0]?.asset).toMatchObject({ url: newUrl, _ref: newUrl });
	});

	it("rewrites a size copy of a rotated original in a media field", () => {
		const value = JSON.stringify({ provider: "external", id: "", src: sizeCopy });

		expect(findMatchingUrl(extractMediaUrl(value), urlMap, buildBaseUrlMap(urlMap))).toBe(newUrl);
	});

	it("rewrites size copies of a rotated original in HTML", () => {
		const html = `<img src="${sizeCopy}"><img src="${uploads}/photo-rotated-300x200.jpg">`;

		expect(rewriteStringUrls(html, urlMap, buildBaseUrlMap(urlMap)).newValue).toBe(
			`<img src="${newUrl}"><img src="${newUrl}">`,
		);
	});

	it("keeps the mapping of an unrotated attachment with the same name", () => {
		const unrotatedUrl = "/_emdash/api/media/file/other-photo.jpg";
		for (const map of [
			{ [`${uploads}/photo.jpg`]: unrotatedUrl, ...urlMap },
			{ ...urlMap, [`${uploads}/photo.jpg`]: unrotatedUrl },
		]) {
			const baseMap = buildBaseUrlMap(map);
			expect(findMatchingUrl(sizeCopy, map, baseMap)).toBe(unrotatedUrl);
			expect(findMatchingUrl(rotated, map, baseMap)).toBe(newUrl);
			expect(rewriteStringUrls(`<img src="${sizeCopy}">`, map, baseMap).newValue).toBe(
				`<img src="${unrotatedUrl}">`,
			);
		}
	});

	it("rewrites size copies of an edited image but not its unedited original", () => {
		const edited = `${uploads}/photo-e1700000000000.jpg`;
		const editedCopy = `${uploads}/photo-e1700000000000-300x200.jpg`;
		const map = { [edited]: newUrl };
		const baseMap = buildBaseUrlMap(map);

		expect(findMatchingUrl(editedCopy, map, baseMap)).toBe(newUrl);
		expect(rewriteStringUrls(`<img src="${editedCopy}">`, map, baseMap).newValue).toBe(
			`<img src="${newUrl}">`,
		);
		expect(findMatchingUrl(`${uploads}/photo.jpg`, map, baseMap)).toBeNull();
		expect(findMatchingUrl(sizeCopy, map, baseMap)).toBeNull();
	});
});
