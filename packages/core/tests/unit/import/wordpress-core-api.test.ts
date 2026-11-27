/**
 * Import from a WordPress site without the EmDash Exporter plugin, through the
 * core REST API. The fixture holds the core REST answers of a WordPress 7 site
 * with Yoast SEO, a custom taxonomy, a classic menu, comments, drafts and
 * private and scheduled posts, recorded with an administrator's application
 * password.
 */

import { readFileSync } from "node:fs";

import { gutenbergToPortableText } from "@emdash-cms/gutenberg-to-portable-text";
import type { Kysely } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { handleContentCreate, handleContentSchedule } from "../../../src/api/handlers/content.js";
import { POST as executeRoute } from "../../../src/astro/routes/api/import/wordpress-plugin/execute.js";
import {
	buildBaseUrlMap,
	rewritePortableTextUrls,
} from "../../../src/astro/routes/api/import/wordpress/rewrite-url-helpers.js";
import { BylineRepository } from "../../../src/database/repositories/byline.js";
import { OptionsRepository } from "../../../src/database/repositories/options.js";
import { TaxonomyRepository } from "../../../src/database/repositories/taxonomy.js";
import type { Database } from "../../../src/database/types.js";
import { probeUrl, SiteChallengeError } from "../../../src/import/registry.js";
import {
	fetchPluginCommentsPage,
	fetchPluginContentPage,
	fetchPluginMedia,
	fetchPluginMenus,
	fetchPluginTaxonomies,
	wordpressPluginSource,
} from "../../../src/import/sources/wordpress-plugin.js";
import { setDefaultDnsResolver } from "../../../src/import/ssrf.js";
import { getMenuWithDb } from "../../../src/menus/index.js";
import { SchemaRegistry } from "../../../src/schema/registry.js";
import { setupTestDatabase, teardownTestDatabase } from "../../utils/test-db.js";

interface RecordedResponse {
	status: number;
	headers: Record<string, string>;
	body: unknown;
}

const site = "https://wp.example.com";
const token = "YWRtaW46cGFzc3dvcmQ=";

const recorded: Record<string, RecordedResponse> = JSON.parse(
	readFileSync(new URL("../../fixtures/wordpress-core-api/site.json", import.meta.url), "utf8"),
);

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

let previousResolver: ReturnType<typeof setDefaultDnsResolver> | undefined;
beforeAll(() => {
	previousResolver = setDefaultDnsResolver(async () => ["93.184.216.34"]);
});
afterAll(() => {
	setDefaultDnsResolver(previousResolver ?? null);
});

function requestUrl(input: RequestInfo | URL): URL {
	return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
}

function route(url: URL): { route: string; query: string; restRoute: boolean } {
	const params = new URLSearchParams(url.search);
	const restRoute = params.get("rest_route");
	params.delete("rest_route");
	params.sort();
	return {
		route: restRoute ?? url.pathname.replace(/^\/wp-json/, ""),
		query: params.toString(),
		restRoute: restRoute !== null,
	};
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

/**
 * Serve the recorded site. `plainPermalinks` turns off `/wp-json/` like a site
 * with plain permalinks; `alter` changes a recorded body before it is served.
 */
function serveSite(
	options: {
		plainPermalinks?: boolean;
		alter?: (route: string, body: unknown) => unknown;
	} = {},
) {
	mockFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
		const url = requestUrl(input);
		const request = route(url);
		if (options.plainPermalinks && !request.restRoute) {
			return Promise.resolve(new Response("<html>Not Found</html>", { status: 404 }));
		}
		if (request.route.startsWith("/emdash/v1/")) {
			return Promise.resolve(json({ code: "rest_no_route" }, 404));
		}
		const authorized = new Headers(init?.headers).get("Authorization") === `Basic ${token}`;
		if (url.searchParams.get("context") === "edit" && !authorized) {
			return Promise.resolve(
				json(
					{
						code: "rest_forbidden_context",
						message: "Sorry, you are not allowed.",
					},
					401,
				),
			);
		}
		const answer = recorded[request.query ? `${request.route}?${request.query}` : request.route];
		if (!answer) {
			return Promise.reject(new Error(`No recorded answer for ${request.route}?${request.query}`));
		}
		const body = options.alter
			? options.alter(request.route, structuredClone(answer.body))
			: answer.body;
		return Promise.resolve(json(body, answer.status, answer.headers));
	});
}

beforeEach(() => {
	mockFetch.mockReset();
});

describe("WordPress import through the core REST API", () => {
	it("offers a direct import for a site that accepts application passwords", async () => {
		serveSite();

		const result = await probeUrl(site);

		expect(result.bestMatch).toMatchObject({
			sourceId: "wordpress-rest",
			suggestedAction: { type: "proceed" },
			auth: { type: "password" },
			capabilities: { privateContent: true },
		});
	});

	it("analyzes every post type, status, author and taxonomy", async () => {
		serveSite();

		const analysis = await wordpressPluginSource.analyze({ type: "url", url: site, token }, {});

		expect(analysis.postTypes.map((type) => [type.name, type.count])).toEqual([
			["post", 6],
			["page", 3],
			["evento", 1],
			["faq", 1],
		]);
		expect(
			analysis.authors.map((author) => [author.login, author.displayName, author.postCount]),
		).toEqual([
			["admin", "admin", 2],
			["autora", "Ana Autora", 3],
			["gerente", "Gerente Loja", 1],
		]);
		expect(analysis.categories).toBe(4);
		expect(analysis.tags).toBe(14);
		expect(analysis.attachments.count).toBe(3);
		expect(analysis.attachments.items[0]).toMatchObject({
			url: `${site}/wp-content/uploads/2026/11/cao.png`,
			alt: "Um cão caramelo",
			width: 64,
			height: 48,
		});
	});

	it("reads raw block content, every status, terms, the featured image and Yoast SEO", async () => {
		serveSite();

		const { items } = await fetchPluginContentPage({
			siteUrl: site,
			token,
			postType: "post",
			page: 1,
			perPage: 50,
			includeDrafts: true,
		});

		expect(items.map((item) => [item.slug, item.status, item.author])).toEqual([
			["vacinas-do-filhote", "publish", "admin"],
			["racas-de-caes", "publish", "autora"],
			["rascunho-sobre-racao", "draft", "autora"],
			["nota-privada", "private", undefined],
			["post-agendado", "future", undefined],
			["promocao-de-racao", "publish", "gerente"],
		]);
		expect(items.at(-1)!.tags).toEqual(
			Array.from({ length: 12 }, (_, index) => `t${String(index + 1).padStart(2, "0")}`),
		);
		const [vaccines] = items;
		expect(vaccines).toMatchObject({
			title: "Vacinas do filhote",
			excerpt: "Quando vacinar o filhote",
			date: new Date("2026-06-30T08:00:00Z"),
			categories: ["vacinas"],
			tags: ["filhote"],
			customTaxonomies: { raca: ["labrador"] },
			featuredImage: `${site}/wp-content/uploads/2026/11/cao.png`,
			meta: {
				_yoast: {
					title: "Vacinas do filhote: o calendário completo",
					description: "Veja quando vacinar o filhote e quais reforços ele precisa.",
				},
			},
		});
		expect(vaccines!.content.map((block) => block._type)).toEqual([
			"block",
			"block",
			"block",
			"block",
			"image",
			"embed",
		]);
		expect(vaccines!.content[1]).toMatchObject({ style: "h2" });
	});

	it("reads the SEO title and description the editor wrote in Yoast", async () => {
		serveSite();

		const { items } = await fetchPluginContentPage({
			siteUrl: site,
			token,
			postType: "post",
			page: 1,
			perPage: 50,
			includeDrafts: true,
		});

		expect(items.map((item) => [item.sourceId, item.seo])).toEqual([
			[
				7,
				{
					title: "Vacinas do filhote: o calendário completo",
					description: "Veja quando vacinar o filhote e quais reforços ele precisa.",
				},
			],
			[8, {}],
			[9, {}],
			[10, {}],
			[11, {}],
			[21, {}],
		]);
	});

	it("resolves Yoast variables, leaves out the site name and skips what the site makes the same way", async () => {
		const yoast: Record<number, { meta: Record<string, string>; head?: Record<string, string> }> = {
			7: {
				meta: {
					_yoast_wpseo_title: "%%title%% para tutores %%sep%% %%sitename%%",
					_yoast_wpseo_metadesc: "%%excerpt%%",
				},
				head: {
					title: "Vacinas do filhote para tutores - Cão Local",
					description: "Quando vacinar",
				},
			},
			8: {
				meta: { _yoast_wpseo_title: "%%title%% %%sep%% %%sitename%%" },
				head: { title: "Raças de cães - Cão Local" },
			},
			9: {
				meta: {
					_yoast_wpseo_title: "Ração: o guia %%primary_category%%",
					_yoast_wpseo_metadesc: "  Tudo sobre ração  ",
				},
			},
			21: {
				meta: { _yoast_wpseo_title: "Promoção de ração" },
				head: { title: "Promoção de ração" },
			},
			10: {
				meta: { _yoast_wpseo_title: "%%title%% %%page%%" },
				head: { title: 42 } as unknown as Record<string, string>,
			},
		};
		serveSite({
			alter: (path, body) => {
				if (path !== "/wp/v2/posts" || !Array.isArray(body)) return body;
				for (const post of body as Array<Record<string, unknown>>) {
					const change = yoast[post.id as number];
					if (!change) continue;
					post.meta = { ...(post.meta as object), ...change.meta };
					if (change.head) post.yoast_head_json = change.head;
					else delete post.yoast_head_json;
				}
				return body;
			},
		});

		const { items } = await fetchPluginContentPage({
			siteUrl: site,
			token,
			postType: "post",
			page: 1,
			perPage: 50,
			includeDrafts: true,
		});

		const seo = new Map(items.map((item) => [item.sourceId, item.seo]));
		expect(seo.get(7)).toEqual({ title: "Vacinas do filhote para tutores" });
		expect(seo.get(8)).toEqual({});
		expect(seo.get(9)).toEqual({ description: "Tudo sobre ração" });
		expect(seo.get(21)).toEqual({});
		expect(seo.get(10)).toEqual({});
	});

	it("cuts a site name WordPress stores with HTML entities from the end of the title", async () => {
		serveSite({
			alter: (path, body) => {
				if (path === "/wp/v2/settings")
					return { ...(body as object), title: "Pet&#039;s &amp; Co" };
				if (path !== "/wp/v2/posts" || !Array.isArray(body)) return body;
				const [first] = body as Array<Record<string, unknown>>;
				first!.meta = {
					...(first!.meta as object),
					_yoast_wpseo_title: "%%title%% em casa %%sep%% %%sitename%%",
				};
				first!.yoast_head_json = { title: "Vacinas do filhote em casa » Pet's & Co" };
				return body;
			},
		});

		const { items } = await fetchPluginContentPage({
			siteUrl: site,
			token,
			postType: "post",
			page: 1,
			perPage: 50,
			includeDrafts: true,
		});

		expect(items[0]!.seo?.title).toBe("Vacinas do filhote em casa");
	});

	it("cuts a separator written as text before the site name, and keeps a site name that is part of the sentence", async () => {
		const titles: Record<number, [string, string]> = {
			7: ["%%title%% - %%sitename%%", "Vacinas do filhote - Cão Local"],
			8: ["Raças: conheça a %%sitename%%", "Raças: conheça a Cão Local"],
		};
		serveSite({
			alter: (path, body) => {
				if (path !== "/wp/v2/posts" || !Array.isArray(body)) return body;
				for (const post of body as Array<Record<string, unknown>>) {
					const change = titles[post.id as number];
					if (!change) continue;
					post.meta = { ...(post.meta as object), _yoast_wpseo_title: change[0] };
					post.yoast_head_json = { title: change[1] };
				}
				return body;
			},
		});

		const { items } = await fetchPluginContentPage({
			siteUrl: site,
			token,
			postType: "post",
			page: 1,
			perPage: 50,
			includeDrafts: true,
		});

		const seo = new Map(items.map((item) => [item.sourceId, item.seo]));
		expect(seo.get(7)?.title).toBeUndefined();
		expect(seo.get(8)?.title).toBe("Raças: conheça a Cão Local");
	});

	it("leaves SEO out of a post type without Yoast", async () => {
		serveSite();

		const { items } = await fetchPluginContentPage({
			siteUrl: site,
			token,
			postType: "page",
			page: 1,
			perPage: 50,
			includeDrafts: true,
		});

		expect(items.map((item) => item.seo)).toEqual([undefined, undefined, undefined]);
	});

	it("keeps the term hierarchy, the menu tree and the comment threads", async () => {
		serveSite();

		const [taxonomies, menus, comments] = await Promise.all([
			fetchPluginTaxonomies(site, token),
			fetchPluginMenus(site, token),
			fetchPluginCommentsPage(site, token, 1),
		]);

		const categories = taxonomies.find((taxonomy) => taxonomy.name === "category")!;
		const parent = categories.terms.find((term) => term.slug === "saude-e-cuidados")!;
		expect(categories.terms.find((term) => term.slug === "vacinas")?.parent).toBe(parent.id);
		expect(taxonomies.find((taxonomy) => taxonomy.name === "raca")).toMatchObject({
			label: "Raças",
			label_singular: "Raça",
			post_types: ["post"],
		});

		const [menu] = menus;
		expect(menu).toMatchObject({ name: "principal", label: "Principal" });
		const about = menu!.items.find((item) => item.title === "Sobre")!;
		expect(menu!.items.find((item) => item.title === "Equipe")?.parent_id).toBe(about.id);
		expect(menu!.items.find((item) => item.title === "Instagram")).toMatchObject({
			type: "custom",
			object_id: null,
			target: "_blank",
			classes: "social",
		});

		expect(comments.items.map((comment) => [comment.body, comment.status])).toEqual([
			["Ótimo texto!", "approved"],
			["Concordo.", "approved"],
			["Pendente", "pending"],
		]);
		expect(comments.items[1]!.parent_id).toBe(comments.items[0]!.id);
		expect(comments.items[0]!.date_gmt).toBe("2026-07-01T10:00:00Z");
	});

	it("reads a post type that lives outside the wp/v2 namespace", async () => {
		serveSite();

		const { items } = await fetchPluginContentPage({
			siteUrl: site,
			token,
			postType: "evento",
			page: 1,
			perPage: 50,
			includeDrafts: true,
		});

		expect(items.map((item) => [item.slug, item.author])).toEqual([["feira-de-adocao", "autora"]]);
	});

	it("keeps comment text and malformed entities, and reads a post without content", async () => {
		serveSite({
			alter: (path, body) => {
				if (path === "/wp/v2/comments" && Array.isArray(body)) {
					body[0].content.raw = "Eu &lt;3 isso, x > y &amp; <strong>z</strong><!-- a > b -->";
				}
				if (path === "/wp/v2/categories" && Array.isArray(body)) {
					body[0].name = "Vacinas &#99999999;";
				}
				if (path === "/wp/v2/posts" && Array.isArray(body)) {
					delete body[0].content;
				}
				return body;
			},
		});

		const [comments, taxonomies, content] = await Promise.all([
			fetchPluginCommentsPage(site, token, 1),
			fetchPluginTaxonomies(site, token),
			fetchPluginContentPage({
				siteUrl: site,
				token,
				postType: "post",
				page: 1,
				perPage: 50,
				includeDrafts: true,
			}),
		]);

		expect(comments.items[0]!.body).toBe("Eu <3 isso, x > y & z");
		expect(taxonomies.find((taxonomy) => taxonomy.name === "category")!.terms[0]!.name).toBe(
			"Vacinas &#99999999;",
		);
		expect(content.items[0]).toMatchObject({
			slug: "vacinas-do-filhote",
			content: [],
		});
	});

	it("answers an empty page when posts were deleted during the import", async () => {
		serveSite();
		const served = mockFetch.getMockImplementation()!;
		mockFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
			const url = requestUrl(input);
			if (route(url).route === "/wp/v2/posts" && url.searchParams.get("page") === "2") {
				return Promise.resolve(json({ code: "rest_post_invalid_page_number" }, 400));
			}
			return served(input, init);
		});

		const second = await fetchPluginContentPage({
			siteUrl: site,
			token,
			postType: "post",
			page: 2,
			perPage: 50,
			includeDrafts: true,
		});

		expect(second).toEqual({ items: [], totalPages: 1 });
	});

	it("fails on a 400 that is not past the last page", async () => {
		serveSite();
		const served = mockFetch.getMockImplementation()!;
		mockFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
			const url = requestUrl(input);
			if (route(url).route === "/wp/v2/posts" && url.searchParams.get("page") === "2") {
				return Promise.resolve(json({ code: "blocked_by_waf" }, 400));
			}
			return served(input, init);
		});

		await expect(
			fetchPluginContentPage({
				siteUrl: site,
				token,
				postType: "post",
				page: 2,
				perPage: 50,
				includeDrafts: true,
			}),
		).rejects.toThrow();
	});

	it("reports a Cloudflare challenge on the exporter probe", async () => {
		mockFetch.mockImplementation((input: RequestInfo | URL) => {
			const path = route(requestUrl(input)).route;
			if (path === "/emdash/v1/probe") {
				return Promise.resolve(json({}, 403, { "cf-mitigated": "challenge" }));
			}
			return Promise.resolve(json({ code: "rest_no_route" }, 404));
		});

		await expect(fetchPluginMenus(site, token)).rejects.toThrow(SiteChallengeError);
	});

	it("looks up more than 100 terms of a post in chunks of 100", async () => {
		const ids = Array.from({ length: 150 }, (_, index) => 1000 + index);
		serveSite({
			alter: (path, body) => {
				if (path === "/wp/v2/posts" && Array.isArray(body)) body[0].tags = ids;
				return body;
			},
		});
		const served = mockFetch.getMockImplementation()!;
		const includes: number[][] = [];
		mockFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
			const url = requestUrl(input);
			const include = url.searchParams.get("include");
			if (route(url).route === "/wp/v2/tags" && include) {
				const chunk = include.split(",").map(Number);
				includes.push(chunk);
				return Promise.resolve(
					json(
						chunk.map((id) => ({ id, name: `Tag ${id}`, slug: `tag-${id}`, taxonomy: "post_tag" })),
						200,
						{ "X-WP-Total": String(chunk.length), "X-WP-TotalPages": "1" },
					),
				);
			}
			return served(input, init);
		});

		const { items } = await fetchPluginContentPage({
			siteUrl: site,
			token,
			postType: "post",
			page: 1,
			perPage: 50,
			includeDrafts: true,
		});

		expect(includes.every((chunk) => chunk.length <= 100)).toBe(true);
		expect(includes.flat()).toEqual(expect.arrayContaining(ids));
		expect(items[0]!.tags).toHaveLength(150);
	});

	it("reads the attachments of a post's media shortcodes and shows them as WordPress does", async () => {
		let postId = 0;
		serveSite({
			alter: (path, body) => {
				if (path === "/wp/v2/posts" && Array.isArray(body)) {
					postId = body[0].id;
					body[0].content.raw = 'Intro\n\n[gallery ids="41,40,99"]\n\n[gallery]\n\n[audio]';
				}
				return body;
			},
		});
		const served = mockFetch.getMockImplementation()!;
		const media = [
			{ id: 40, post: 0, source_url: `${site}/a.png`, media_type: "image", mime_type: "image/png", alt_text: "Alt a", caption: { raw: "Legenda <em>a</em>" }, title: { raw: "A" }, date: "2026-11-01T10:00:00" },
			{ id: 41, post: 0, source_url: `${site}/b.png`, media_type: "image", mime_type: "image/png", alt_text: "", caption: { raw: "" }, title: { raw: "B" }, date: "2026-11-01T10:00:00" },
		];
		const queries: URLSearchParams[] = [];
		mockFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
			const url = requestUrl(input);
			if (route(url).route !== "/wp/v2/media") return served(input, init);
			queries.push(url.searchParams);
			const include = url.searchParams.get("include");
			const owned = [
				{ id: 50, post: postId, source_url: `${site}/c.png`, media_type: "image", mime_type: "image/png", alt_text: "", caption: { raw: "" }, title: { raw: "C" } },
				{ id: 51, post: postId, source_url: `${site}/song.mp3`, media_type: "file", mime_type: "audio/mpeg", title: { raw: "Song" } },
			];
			const found = include
				? media.filter((each) => include.split(",").includes(String(each.id)))
				: owned;
			return Promise.resolve(
				json(found, 200, { "X-WP-Total": String(found.length), "X-WP-TotalPages": "1" }),
			);
		});

		const { items } = await fetchPluginContentPage({
			siteUrl: site,
			token,
			postType: "post",
			page: 1,
			perPage: 50,
			includeDrafts: true,
		});

		expect(queries.map((query) => [query.get("include"), query.get("parent")])).toEqual([
			["40,41,99", null],
			[null, String(postId)],
		]);
		expect(queries.every((query) => query.get("context") === "edit")).toBe(true);
		const content = items[0]!.content as Array<Record<string, unknown>>;
		expect(content.map((block) => block._type)).toEqual(["block", "gallery", "gallery", "embed"]);
		expect(content[1]).toMatchObject({
			images: [
				{ asset: { url: `${site}/b.png` }, alt: "" },
				{ asset: { url: `${site}/a.png` }, alt: "Alt a", caption: "Legenda a" },
			],
		});
		expect(content[2]).toMatchObject({ images: [{ asset: { url: `${site}/c.png` } }] });
		expect(content[3]).toMatchObject({ provider: "audio", url: `${site}/song.mp3` });
		expect(items.slice(1).every((item) => item.content.every((block) => block._type !== "gallery"))).toBe(true);
	});

	it("points a shortcode gallery and player at the CMS media once the files are imported", () => {
		const image = `${site}/wp-content/uploads/2026/11/a-150x150.png`;
		const original = `${site}/wp-content/uploads/2026/11/a.png`;
		const song = `${site}/wp-content/uploads/2026/11/song.mp3`;
		const blocks = gutenbergToPortableText('[gallery ids="40"]\n\n[audio]', {
			attachments: {
				post: 7,
				media: {
					"40": { url: image, mediaType: "image" },
					"41": { url: song, parent: 7, mimeType: "audio/mpeg" },
				},
			},
		});
		const map = {
			[original]: "/_emdash/media/file/imported/a.png",
			[song]: "/_emdash/media/file/imported/song.mp3",
		};

		rewritePortableTextUrls(blocks, map, buildBaseUrlMap(map));

		expect(blocks).toMatchObject([
			{
				_type: "gallery",
				images: [{ asset: { url: map[original], _ref: map[original] } }],
			},
			{ _type: "embed", provider: "audio", url: map[song] },
		]);
	});

	it("fails the page when the attachments of its media shortcodes can't be read", async () => {
		serveSite({
			alter: (path, body) => {
				if (path === "/wp/v2/posts" && Array.isArray(body)) body[0].content.raw = '[gallery ids="40"]';
				return body;
			},
		});
		const served = mockFetch.getMockImplementation()!;
		mockFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) =>
			route(requestUrl(input)).route === "/wp/v2/media"
				? Promise.resolve(json({ code: "internal_server_error" }, 500))
				: served(input, init),
		);

		await expect(
			fetchPluginContentPage({
				siteUrl: site,
				token,
				postType: "post",
				page: 1,
				perPage: 50,
				includeDrafts: true,
			}),
		).rejects.toThrow();
	});

	it("follows a page count that grows while reading and stops at a page that disappears", async () => {
		serveSite();
		const served = mockFetch.getMockImplementation()!;
		const pages: number[] = [];
		mockFetch.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
			const url = requestUrl(input);
			if (route(url).route !== "/wp/v2/categories" || url.searchParams.get("context") !== "edit") {
				return served(input, init);
			}
			const page = Number(url.searchParams.get("page"));
			pages.push(page);
			if (page === 4) return Promise.resolve(json({ code: "rest_term_invalid_page_number" }, 400));
			const id = 2000 + page;
			return Promise.resolve(
				json([{ id, name: `C${page}`, slug: `c${page}`, parent: 0, count: 0 }], 200, {
					"X-WP-Total": "5",
					"X-WP-TotalPages": page === 1 ? "2" : "5",
				}),
			);
		});

		const taxonomies = await fetchPluginTaxonomies(site, token);

		expect(pages).toEqual([1, 2, 3, 4]);
		expect(taxonomies.find((taxonomy) => taxonomy.name === "category")!.terms).toHaveLength(3);
	});

	it("leaves an older EmDash Exporter without menus instead of reading core", async () => {
		mockFetch.mockImplementation((input: RequestInfo | URL) => {
			const path = route(requestUrl(input)).route;
			if (path === "/emdash/v1/probe") return Promise.resolve(json({ emdash_exporter: "1.1" }));
			if (path.startsWith("/emdash/v1/")) {
				return Promise.resolve(json({ code: "rest_no_route" }, 404));
			}
			return Promise.reject(new Error(`Unexpected request to ${path}`));
		});

		await expect(fetchPluginMenus(site, token)).resolves.toEqual([]);
	});

	it("reads a plugin page of 500 from the core pages of 100 that cover it", async () => {
		const total = 650;
		mockFetch.mockImplementation((input: RequestInfo | URL) => {
			const url = requestUrl(input);
			if (route(url).route.startsWith("/emdash/v1/")) {
				return Promise.resolve(json({ code: "rest_no_route" }, 404));
			}
			const page = Number(url.searchParams.get("page"));
			const ids = Array.from({ length: 100 }, (_, index) => (page - 1) * 100 + index + 1).filter(
				(id) => id <= total,
			);
			if (ids.length === 0)
				return Promise.resolve(json({ code: "rest_post_invalid_page_number" }, 400));
			return Promise.resolve(
				json(
					ids.map((id) => ({
						id,
						source_url: `${site}/${id}.jpg`,
						mime_type: "image/jpeg",
					})),
					200,
					{ "X-WP-Total": String(total), "X-WP-TotalPages": "7" },
				),
			);
		});

		const second = await fetchPluginMedia(site, token, 2, 500);

		expect(second.items.map((item) => item.id)).toEqual(
			Array.from({ length: 150 }, (_, index) => 501 + index),
		);
		expect(second.pages).toBe(2);
		expect(second.total).toBe(total);
	});

	it("reads the core API through ?rest_route= on a site with plain permalinks", async () => {
		serveSite({ plainPermalinks: true });

		const analysis = await wordpressPluginSource.analyze({ type: "url", url: site, token }, {});

		expect(analysis.postTypes).toHaveLength(4);
		const coreCalls = mockFetch.mock.calls
			.map(([input]) => requestUrl(input as RequestInfo | URL))
			.filter((url) => route(url).route.startsWith("/wp/v2/"));
		expect(coreCalls.length).toBeGreaterThan(0);
		expect(coreCalls.every((url) => url.searchParams.has("rest_route"))).toBe(true);
	});

	it("reports the WordPress refusal when the application password is missing", async () => {
		serveSite();

		await expect(
			wordpressPluginSource.analyze({ type: "url", url: site, token: "bm9wZTpub3Bl" }, {}),
		).rejects.toThrow("Sorry, you are not allowed.");
	});
});

describe("WordPress import through the core REST API: execute", () => {
	let db: Kysely<Database>;

	beforeEach(async () => {
		db = await setupTestDatabase();
		const registry = new SchemaRegistry(db);
		for (const [slug, label] of [
			["posts", "Post"],
			["pages", "Page"],
		] as const) {
			await registry.createCollection({
				slug,
				label: `${label}s`,
				labelSingular: label,
			});
			await registry.createField(slug, {
				slug: "title",
				label: "Title",
				type: "string",
			});
			await registry.createField(slug, {
				slug: "content",
				label: "Content",
				type: "portableText",
			});
		}
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	it("imports posts, pages, SEO, bylines, terms, the menu, comments and the site title", async () => {
		serveSite();
		const emdash = {
			db,
			handleContentCreate: (collection: string, body: { data: Record<string, unknown> }) =>
				handleContentCreate(db, collection, body),
			handleContentSchedule: (collection: string, id: string, scheduledAt: string) =>
				handleContentSchedule(db, collection, id, scheduledAt),
			getManifest: async () => ({ collections: { posts: {}, pages: {} } }),
		};
		const request = new Request("http://localhost/_emdash/api/import/wordpress-plugin/execute", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-EmDash-Request": "1",
			},
			body: JSON.stringify({
				url: site,
				token,
				config: {
					postTypeMappings: {
						post: { collection: "posts", enabled: true },
						page: { collection: "pages", enabled: true },
					},
					skipExisting: true,
					importLogo: false,
				},
			}),
		});

		const response = await executeRoute({
			request,
			locals: { emdash, user: { id: "admin", role: 50 } },
			// eslint-disable-next-line typescript/no-unsafe-type-assertion -- minimal Astro context
		} as never);

		expect(response.status).toBe(200);
		const { data } = (await response.json()) as {
			data: {
				result: {
					imported: number;
					errors: unknown[];
					comments: { imported: number };
				};
			};
		};
		expect(data.result.errors).toEqual([]);
		expect(data.result.imported).toBe(9);
		expect(data.result.comments.imported).toBe(3);

		const posts = await db
			// eslint-disable-next-line typescript/no-explicit-any -- dynamic ec_ table not in the static schema
			.selectFrom("ec_posts" as any)
			.select(["id", "slug", "status", "seo_title", "seo_description"])
			.orderBy("slug")
			.execute();
		expect(posts.map((post) => [post.slug, post.status])).toEqual([
			["nota-privada", "draft"],
			["post-agendado", "scheduled"],
			["promocao-de-racao", "published"],
			["racas-de-caes", "published"],
			["rascunho-sobre-racao", "draft"],
			["vacinas-do-filhote", "published"],
		]);
		const vaccines = posts.find((post) => post.slug === "vacinas-do-filhote")!;
		expect(vaccines).toMatchObject({
			seo_title: "Vacinas do filhote: o calendário completo",
			seo_description: "Veja quando vacinar o filhote e quais reforços ele precisa.",
		});

		const terms = await new TaxonomyRepository(db).getTermsForEntry("posts", vaccines.id as string);
		expect(
			terms.map((term) => [term.name, term.slug]).toSorted(([a], [b]) => a!.localeCompare(b!)),
		).toEqual([
			["category", "vacinas"],
			["raca", "labrador"],
			["tag", "filhote"],
		]);

		const breeds = posts.find((post) => post.slug === "racas-de-caes")!;
		const bylines = await new BylineRepository(db).getContentBylines("posts", breeds.id as string);
		expect(bylines.map((credit) => [credit.byline.slug, credit.byline.displayName])).toEqual([
			["autora", "Ana Autora"],
		]);

		const menu = await getMenuWithDb("principal", db);
		expect(menu?.items.map((item) => item.label)).toEqual([
			"Sobre",
			"Saúde e Cuidados",
			"Instagram",
			"Vacinas",
		]);
		expect(menu?.items[0]?.children.map((item) => item.label)).toEqual(["Equipe"]);

		expect(await new OptionsRepository(db).get("site:title")).toBe("Cão Local");
	});
});
