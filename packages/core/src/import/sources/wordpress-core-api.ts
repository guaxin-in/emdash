/**
 * The EmDash Exporter API, answered from the WordPress core REST API
 *
 * A site without the EmDash Exporter plugin still serves everything an import
 * needs through `wp/v2` when the request carries an application password of an
 * administrator: raw block content, drafts and private posts, users, terms,
 * classic menus, comments, site settings and media. This module builds the
 * exporter's responses from those endpoints, so the plugin import flow runs
 * unchanged against any WordPress site.
 */

import {
	shortcodeAttachmentNeeds,
	type WordPressAttachment,
} from "@emdash-cms/gutenberg-to-portable-text";

import type { PluginComment } from "../comments.js";
import type { PluginMenu, PluginMenuItem } from "../menus.js";
import { SiteChallengeError } from "../registry.js";
import { ssrfSafeFetch } from "../ssrf.js";
import type { PostSeo } from "../types.js";
import type {
	fetchPluginTaxonomies,
	PluginAnalyzeResponse,
	PluginContentResponse,
	PluginMediaItem,
	PluginMediaResponse,
	PluginPost,
} from "./wordpress-plugin.js";

type PluginTaxonomy = Awaited<ReturnType<typeof fetchPluginTaxonomies>>[number];

const CORE_PAGE_SIZE = 100;

const CONCURRENT_REQUESTS = 6;

const MAX_CODE_POINT = 0x10ffff;

const FIELDS = {
	user: "id,username,email,name,slug",
	term: "id,name,slug,description,parent,count,taxonomy",
	media: "id,source_url,mime_type,alt_text,title,caption,description,media_details",
	attachment: "id,post,source_url,mime_type,media_type,alt_text,title,caption,date",
	post: "id,type,status,slug,generated_slug,title,content,excerpt,date,date_gmt,modified,modified_gmt,author,parent,menu_order,meta,_links,_embedded,yoast_head_json.title,yoast_head_json.description",
	menu: "id,name,slug",
	menuItem: "id,type,object,object_id,parent,menu_order,title,url,target,classes",
	comment: "id,post,parent,author_name,author_email,status,date_gmt,content",
};

const ALL_STATUSES = ["publish", "future", "draft", "pending", "private"];

const HTML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g;

const TAG_PATTERN = /<\/?[a-z!][^>]*>/gi;

const PATH_BASENAME = /[^/]*$/;

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: "\u00A0",
};

const ENTITY_PATTERN = /&(#\d+|#x[\da-f]+|amp|lt|gt|quot|apos|nbsp);/gi;

interface CoreRequest {
	siteUrl: string;
	headers: Headers;
	restRoute: boolean;
	timeoutMs: number;
}

interface CorePage<T> {
	items: T[];
	total: number;
	totalPages: number;
}

class CoreResponseError extends Error {
	constructor(readonly response: Response) {
		super(`WordPress answered ${response.status}`);
	}
}

interface CoreRoute {
	rest_base: string;
	rest_namespace?: string;
}

interface CoreType extends CoreRoute {
	slug: string;
	name: string;
	viewable: boolean;
	hierarchical: boolean;
	supports?: Record<string, unknown>;
	taxonomies: string[];
	labels?: { singular_name?: string };
}

interface CoreTaxonomy extends CoreRoute {
	slug: string;
	name: string;
	hierarchical: boolean;
	types: string[];
	labels?: { singular_name?: string };
}

interface CoreTerm {
	id: number;
	name: string;
	slug: string;
	description: string;
	parent?: number;
	count: number;
	taxonomy: string;
}

interface CoreUser {
	id: number;
	username?: string;
	email?: string;
	name: string;
	slug: string;
}

interface CoreRendered {
	raw?: string;
	rendered?: string;
}

interface CoreMedia {
	id: number;
	source_url: string;
	mime_type: string;
	alt_text?: string;
	title?: CoreRendered;
	caption?: CoreRendered;
	description?: CoreRendered;
	media_details?: {
		width?: number;
		height?: number;
		filesize?: number;
		file?: string;
	};
}

interface CoreAttachment {
	id: number;
	post?: number | null;
	source_url: string;
	mime_type?: string;
	media_type?: string;
	alt_text?: string;
	title?: CoreRendered;
	caption?: CoreRendered;
	date?: string;
}

interface CorePost {
	id: number;
	type: string;
	status: string;
	slug: string;
	generated_slug?: string;
	title?: CoreRendered;
	content?: CoreRendered;
	excerpt?: CoreRendered;
	date: string;
	date_gmt: string | null;
	modified: string;
	modified_gmt: string | null;
	author?: number;
	parent?: number;
	menu_order?: number;
	meta?: Record<string, unknown>;
	yoast_head_json?: { title?: unknown; description?: unknown };
	_embedded?: {
		"wp:featuredmedia"?: Array<CoreMedia | { code: string }>;
	};
}

interface CoreMenu {
	id: number;
	name: string;
	slug: string;
}

interface CoreMenuItem {
	id: number;
	type: string;
	object: string;
	object_id: number;
	parent: number;
	menu_order: number;
	title: CoreRendered;
	url: string;
	target: string;
	classes: string[];
}

interface CoreComment {
	id: number;
	post: number;
	parent: number;
	author_name: string;
	author_email?: string;
	status: string;
	date_gmt: string;
	content: CoreRendered;
}

interface CoreSettings {
	title?: string;
	description?: string;
	site_logo?: number;
	site_icon?: number;
}

function collectionRoute(route: CoreRoute): string {
	return `${route.rest_namespace ?? "wp/v2"}/${route.rest_base}`;
}

async function inBatches<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = [];
	for (let start = 0; start < items.length; start += CONCURRENT_REQUESTS) {
		// oxlint-disable-next-line no-await-in-loop -- bounds the requests in flight
		results.push(...(await Promise.all(items.slice(start, start + CONCURRENT_REQUESTS).map(run))));
	}
	return results;
}

export function discard(response: Response): void {
	void response.body?.cancel();
}

function coreUrl(request: CoreRequest, route: string, params: Record<string, string>): string {
	const url = request.restRoute
		? new URL(`${request.siteUrl}/`)
		: new URL(`${request.siteUrl}/wp-json/${route}`);
	if (request.restRoute) url.searchParams.set("rest_route", `/${route}`);
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	return url.toString();
}

async function coreFetch(
	request: CoreRequest,
	route: string,
	params: Record<string, string> = {},
): Promise<Response> {
	const response = await ssrfSafeFetch(coreUrl(request, route, params), {
		headers: request.headers,
		signal: AbortSignal.timeout(request.timeoutMs),
	});
	if (response.headers.get("cf-mitigated") === "challenge") {
		throw new SiteChallengeError();
	}
	if (!response.ok) {
		throw new CoreResponseError(response);
	}
	return response;
}

async function coreJson<T>(
	request: CoreRequest,
	route: string,
	params: Record<string, string> = {},
): Promise<T> {
	const response = await coreFetch(request, route, params);
	// eslint-disable-next-line typescript/no-unsafe-type-assertion -- shape of a core REST endpoint
	return (await response.json()) as T;
}

function headerCount(response: Response, name: string): number | undefined {
	const value = Number(response.headers.get(name) ?? Number.NaN);
	return Number.isInteger(value) && value >= 0 ? value : undefined;
}

async function corePage<T>(
	request: CoreRequest,
	route: string,
	params: Record<string, string>,
): Promise<CorePage<T>> {
	const response = await coreFetch(request, route, params);
	// eslint-disable-next-line typescript/no-unsafe-type-assertion -- shape of a core REST endpoint
	const items = (await response.json()) as T[];
	return {
		items,
		total: headerCount(response, "X-WP-Total") ?? items.length,
		totalPages: headerCount(response, "X-WP-TotalPages") ?? 1,
	};
}

async function coreTotal(
	request: CoreRequest,
	route: string,
	params: Record<string, string>,
): Promise<number> {
	return (await corePage(request, route, { ...params, per_page: "1", _fields: "id" })).total;
}

/** One page of 100, or null when posts were deleted and the page no longer exists. */
async function readPage<T>(
	request: CoreRequest,
	route: string,
	params: Record<string, string>,
	page: number,
): Promise<CorePage<T> | null> {
	try {
		return await corePage<T>(request, route, {
			...params,
			per_page: String(CORE_PAGE_SIZE),
			page: String(page),
		});
	} catch (error) {
		const past = page > 1 ? await pastLastPage(error) : null;
		if (!past) throw error;
		discard(past);
		return null;
	}
}

async function coreAll<T>(
	request: CoreRequest,
	route: string,
	params: Record<string, string> = {},
): Promise<T[]> {
	const items: T[] = [];
	let page = 1;
	let totalPages = 1;
	while (page <= totalPages) {
		// oxlint-disable-next-line no-await-in-loop -- one page at a time, until the last one WordPress reports
		const result = await readPage<T>(request, route, params, page);
		if (!result || result.items.length === 0) break;
		items.push(...result.items);
		totalPages = Math.max(totalPages, result.totalPages);
		page++;
	}
	return items;
}

/** The 400 WordPress answers for a page past the last one, or null for any other error. */
async function pastLastPage(error: unknown): Promise<Response | null> {
	if (!(error instanceof CoreResponseError) || error.response.status !== 400) return null;
	let body: unknown;
	try {
		body = await error.response.clone().json();
	} catch {
		return null;
	}
	const code = body && typeof body === "object" && "code" in body ? body.code : undefined;
	return typeof code === "string" && code.endsWith("_invalid_page_number") ? error.response : null;
}

/**
 * A plugin page of `perPage` items, read from the core pages of 100 that
 * cover it. The plugin pages media and comments by 500.
 */
async function pluginPage<T>(
	request: CoreRequest,
	route: string,
	params: Record<string, string>,
	page: number,
	perPage: number,
): Promise<CorePage<T>> {
	const first = (page - 1) * perPage;
	const firstCorePage = Math.floor(first / CORE_PAGE_SIZE) + 1;
	const lastCorePage = Math.floor((first + perPage - 1) / CORE_PAGE_SIZE) + 1;
	const items: T[] = [];
	let total = 0;
	for (let corePageNumber = firstCorePage; corePageNumber <= lastCorePage; corePageNumber++) {
		// oxlint-disable-next-line no-await-in-loop -- stops at the last core page
		const result = await corePage<T>(request, route, {
			...params,
			per_page: String(CORE_PAGE_SIZE),
			page: String(corePageNumber),
		}).catch(async (error: unknown) => {
			const past = page > 1 || corePageNumber > firstCorePage ? await pastLastPage(error) : null;
			if (past) {
				discard(past);
				return null;
			}
			throw error;
		});
		if (!result) {
			// oxlint-disable-next-line no-await-in-loop -- runs once, on the way out
			if (items.length === 0) total = await coreTotal(request, route, params);
			break;
		}
		total = result.total;
		items.push(...result.items);
		if (corePageNumber >= result.totalPages) break;
	}
	const offset = first - (firstCorePage - 1) * CORE_PAGE_SIZE;
	return {
		items: items.slice(offset, offset + perPage),
		total,
		totalPages: Math.ceil(total / perPage),
	};
}

function decodeEntities(text: string): string {
	return text.replace(ENTITY_PATTERN, (entity, name: string) => {
		if (name.startsWith("#")) {
			const hex = name[1] === "x" || name[1] === "X";
			const codePoint = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
			return codePoint <= MAX_CODE_POINT ? String.fromCodePoint(codePoint) : entity;
		}
		return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
	});
}

function plainText(html: string | undefined): string {
	return decodeEntities(
		(html ?? "").replace(HTML_COMMENT_PATTERN, "").replace(TAG_PATTERN, ""),
	).trim();
}

function rawText(field: CoreRendered | undefined): string {
	return field?.raw ?? plainText(field?.rendered);
}

function contentTypes(types: Record<string, CoreType>): CoreType[] {
	return Object.values(types).filter((type) => type.viewable && type.slug !== "attachment");
}

function contentTaxonomies(
	taxonomies: Record<string, CoreTaxonomy>,
	postTypes: CoreType[],
): CoreTaxonomy[] {
	const slugs = new Set(postTypes.map((type) => type.slug));
	return Object.values(taxonomies).filter((taxonomy) =>
		taxonomy.types.some((type) => slugs.has(type)),
	);
}

async function authorCounts(
	request: CoreRequest,
	postTypes: CoreType[],
	status: string,
): Promise<Map<number, number>> {
	const posts = await inBatches(
		postTypes.filter((type) => type.supports?.author),
		(type) =>
			coreAll<{ author?: number }>(request, collectionRoute(type), {
				status,
				orderby: "id",
				order: "asc",
				_fields: "author",
			}),
	);
	const counts = new Map<number, number>();
	for (const { author } of posts.flat()) {
		if (author) counts.set(author, (counts.get(author) ?? 0) + 1);
	}
	return counts;
}

async function byIds<T extends { id: number }>(
	request: CoreRequest,
	route: string,
	ids: number[],
	params: Record<string, string>,
): Promise<Map<number, T>> {
	const unique = [...new Set(ids.filter((id) => id > 0))].toSorted((a, b) => a - b);
	const found = new Map<number, T>();
	for (let start = 0; start < unique.length; start += CORE_PAGE_SIZE) {
		// oxlint-disable-next-line no-await-in-loop -- keeps each include list within one page and a short URL
		const chunk = await coreAll<T>(request, route, {
			...params,
			include: unique.slice(start, start + CORE_PAGE_SIZE).join(","),
		});
		for (const item of chunk) found.set(item.id, item);
	}
	return found;
}

async function usersById(request: CoreRequest, ids: number[]): Promise<Map<number, CoreUser>> {
	return byIds<CoreUser>(request, "wp/v2/users", ids, {
		context: "edit",
		orderby: "include",
		_fields: FIELDS.user,
	});
}

function login(user: CoreUser): string {
	return user.username ?? user.slug;
}

function mediaItem(media: CoreMedia): PluginMediaItem {
	return {
		id: media.id,
		url: media.source_url,
		filename: (media.media_details?.file ?? media.source_url).match(PATH_BASENAME)?.[0] ?? "",
		mime_type: media.mime_type,
		title: rawText(media.title),
		alt: media.alt_text ?? "",
		caption: rawText(media.caption),
		description: rawText(media.description),
		width: media.media_details?.width,
		height: media.media_details?.height,
		filesize: media.media_details?.filesize,
	};
}

async function answerAnalyze(request: CoreRequest): Promise<PluginAnalyzeResponse> {
	const [index, types, taxonomies] = await Promise.all([
		coreJson<{ name: string; home: string }>(request, "", {
			_fields: "name,home",
		}),
		coreJson<Record<string, CoreType>>(request, "wp/v2/types", {
			context: "edit",
		}),
		coreJson<Record<string, CoreTaxonomy>>(request, "wp/v2/taxonomies", {
			context: "edit",
		}),
	]);
	const postTypes = contentTypes(types);
	const status = ALL_STATUSES.join(",");
	const counts = await authorCounts(request, postTypes, status);
	const authors = [...(await usersById(request, [...counts.keys()])).values()].toSorted(
		(a, b) => a.id - b.id,
	);

	const postTypeAnalyses = await inBatches(postTypes, async (type) => ({
		name: type.slug,
		label: type.name,
		label_singular: type.labels?.singular_name ?? type.name,
		total: await coreTotal(request, collectionRoute(type), { status }),
		by_status: {},
		supports: type.supports ?? {},
		taxonomies: type.taxonomies,
		custom_fields: [],
		hierarchical: type.hierarchical,
		has_archive: false,
	}));

	const taxonomyAnalyses = await inBatches(
		contentTaxonomies(taxonomies, postTypes),
		async (taxonomy) => ({
			name: taxonomy.slug,
			label: taxonomy.name,
			hierarchical: taxonomy.hierarchical,
			term_count: await coreTotal(request, collectionRoute(taxonomy), {
				hide_empty: "false",
			}),
			object_types: taxonomy.types,
		}),
	);

	const authorAnalyses = authors.map((user) => ({
		id: user.id,
		login: login(user),
		email: user.email ?? "",
		display_name: user.name,
		post_count: counts.get(user.id) ?? 0,
	}));

	return {
		site: { title: index.name, url: index.home },
		post_types: postTypeAnalyses,
		taxonomies: taxonomyAnalyses,
		authors: authorAnalyses,
		attachments: {
			count: await coreTotal(request, "wp/v2/media", {}),
			by_type: {},
		},
	};
}

function featuredImage(post: CorePost): PluginPost["featured_image"] {
	const media = post._embedded?.["wp:featuredmedia"]?.[0];
	if (!media || !("source_url" in media)) return undefined;
	const item = mediaItem(media);
	return {
		id: item.id,
		url: item.url,
		filename: item.filename,
		mime_type: item.mime_type,
		alt: item.alt,
		title: item.title,
		caption: item.caption,
		width: item.width ?? null,
		height: item.height ?? null,
	};
}

type TermsByTaxonomy = Map<CoreTaxonomy, Map<number, CoreTerm>>;

function termIds(post: CorePost, taxonomy: CoreTaxonomy): number[] {
	const value: unknown = Object.entries(post).find(([key]) => key === taxonomy.rest_base)?.[1];
	return Array.isArray(value) ? value.filter((id): id is number => typeof id === "number") : [];
}

async function postTerms(
	request: CoreRequest,
	posts: CorePost[],
	taxonomies: CoreTaxonomy[],
): Promise<TermsByTaxonomy> {
	const entries = await inBatches(
		taxonomies,
		async (taxonomy) =>
			[
				taxonomy,
				await byIds<CoreTerm>(
					request,
					collectionRoute(taxonomy),
					posts.flatMap((post) => termIds(post, taxonomy)),
					{ hide_empty: "false", _fields: FIELDS.term },
				),
			] as const,
	);
	return new Map(entries);
}

function postTaxonomies(post: CorePost, terms: TermsByTaxonomy): PluginPost["taxonomies"] {
	const taxonomies: PluginPost["taxonomies"] = {};
	for (const [taxonomy, byId] of terms) {
		const found = termIds(post, taxonomy).flatMap((id) => {
			const term = byId.get(id);
			return term ? [{ id: term.id, name: decodeEntities(term.name), slug: term.slug }] : [];
		});
		if (found.length > 0) taxonomies[taxonomy.slug] = found;
	}
	return taxonomies;
}

function stringValue(value: unknown): string {
	return typeof value === "string" ? value : "";
}

const SITE_NAME_AFTER_SEPARATOR = /(?:%%sep%%|[-–—:·•*⋆|~«»<>‹›])\s*%%sitename%%\s*$/;
const TRAILING_SEPARATOR = /\s+(?:[-–—:·•*⋆|~«»<>‹›]|&[a-z]+;)\s*$/;

function resolvedYoast(raw: string, resolved: unknown): string | undefined {
	const written = raw.trim();
	if (!written) return undefined;
	if (!written.includes("%%")) return written;
	return typeof resolved === "string" ? resolved.trim() || undefined : undefined;
}

function yoastTitle(raw: string, resolved: unknown, siteName: string): string | undefined {
	const title = resolvedYoast(raw, resolved);
	if (!title || !raw.includes("%%") || !SITE_NAME_AFTER_SEPARATOR.test(raw) || !siteName)
		return title;
	if (!title.endsWith(siteName)) return title;
	const withoutName = title.slice(0, -siteName.length);
	return withoutName.replace(TRAILING_SEPARATOR, "").trim() || undefined;
}

function postSeo(post: CorePost, siteName: string): PostSeo | undefined {
	const meta = post.meta;
	if (!meta || !("_yoast_wpseo_title" in meta || "_yoast_wpseo_metadesc" in meta)) return undefined;
	const rawTitle = stringValue(meta._yoast_wpseo_title);
	const rawDescription = stringValue(meta._yoast_wpseo_metadesc);
	const title = yoastTitle(rawTitle, post.yoast_head_json?.title, siteName);
	const description =
		rawDescription.trim() === "%%excerpt%%"
			? undefined
			: resolvedYoast(rawDescription, post.yoast_head_json?.description);
	return {
		...(title && title !== rawText(post.title).trim() ? { title } : {}),
		...(description ? { description } : {}),
	};
}

function needsSiteName(post: CorePost): boolean {
	return SITE_NAME_AFTER_SEPARATOR.test(stringValue(post.meta?._yoast_wpseo_title));
}

function coreSettings(request: CoreRequest): Promise<CoreSettings> {
	return coreJson<CoreSettings>(request, "wp/v2/settings", {
		_fields: "title,description,site_logo,site_icon",
	});
}

function yoast(meta: Record<string, unknown> | undefined): Record<string, string> | undefined {
	if (!meta || !("_yoast_wpseo_title" in meta || "_yoast_wpseo_metadesc" in meta)) return undefined;
	return {
		title: stringValue(meta._yoast_wpseo_title),
		description: stringValue(meta._yoast_wpseo_metadesc),
		focus_keyword: stringValue(meta._yoast_wpseo_focuskw),
	};
}

function attachment(media: CoreAttachment): WordPressAttachment {
	return {
		url: media.source_url,
		...(media.post ? { parent: media.post } : {}),
		...(media.media_type ? { mediaType: media.media_type } : {}),
		...(media.mime_type ? { mimeType: media.mime_type } : {}),
		alt: media.alt_text ?? "",
		caption: media.caption?.raw ?? "",
		title: media.title?.raw ?? "",
		...(media.date ? { date: media.date } : {}),
	};
}

/**
 * The attachments each post's media shortcodes can show, read in one pass for the page:
 * the IDs a gallery lists, and the own attachments of the posts a shortcode shows them from
 */
async function postAttachments(
	request: CoreRequest,
	posts: CorePost[],
): Promise<Map<number, Record<string, WordPressAttachment>>> {
	const needs = new Map(
		posts.map((post) => [post.id, shortcodeAttachmentNeeds(post.content?.raw ?? "", post.id)]),
	);
	const ids = [...needs.values()].flatMap((need) => need.ids);
	const parents = [...new Set([...needs.values()].flatMap((need) => need.parents))].toSorted(
		(a, b) => a - b,
	);
	const params = { context: "edit", _fields: FIELDS.attachment };
	const listed = await byIds<CoreAttachment>(request, "wp/v2/media", ids, params);
	const owned: CoreAttachment[] = [];
	for (let start = 0; start < parents.length; start += CORE_PAGE_SIZE) {
		// oxlint-disable-next-line no-await-in-loop -- keeps each parent list within a short URL
		const chunk = await coreAll<CoreAttachment>(request, "wp/v2/media", {
			...params,
			parent: parents.slice(start, start + CORE_PAGE_SIZE).join(","),
			orderby: "id",
			order: "asc",
		});
		owned.push(...chunk);
	}

	const result = new Map<number, Record<string, WordPressAttachment>>();
	for (const [post, need] of needs) {
		if (need.ids.length === 0 && need.parents.length === 0) continue;
		const media: Record<string, WordPressAttachment> = {};
		for (const id of need.ids) {
			const found = listed.get(id);
			if (found) media[String(id)] = attachment(found);
		}
		for (const found of owned) {
			if (found.post && need.parents.includes(found.post)) {
				media[String(found.id)] = attachment(found);
			}
		}
		result.set(post, media);
	}
	return result;
}

function pluginPost(
	post: CorePost,
	authors: Map<number, CoreUser>,
	terms: TermsByTaxonomy,
	siteName: string,
	attachments?: Record<string, WordPressAttachment>,
): PluginPost {
	const author = post.author ? authors.get(post.author) : undefined;
	return {
		id: post.id,
		post_type: post.type,
		status: post.status,
		slug: post.slug || post.generated_slug || "",
		title: rawText(post.title),
		content: post.content?.raw ?? "",
		excerpt: rawText(post.excerpt),
		date: post.date.replace("T", " "),
		date_gmt: post.date_gmt?.replace("T", " ") ?? "",
		modified: post.modified.replace("T", " "),
		modified_gmt: post.modified_gmt?.replace("T", " ") ?? "",
		author: author
			? {
					id: author.id,
					login: login(author),
					email: author.email ?? "",
					display_name: author.name,
					slug: author.slug,
				}
			: null,
		parent: post.parent || null,
		menu_order: post.menu_order ?? 0,
		taxonomies: postTaxonomies(post, terms),
		featured_image: featuredImage(post),
		meta: post.meta ?? {},
		yoast: yoast(post.meta),
		seo: postSeo(post, siteName),
		...(attachments ? { attachments } : {}),
	};
}

async function answerContent(
	request: CoreRequest,
	params: URLSearchParams,
): Promise<PluginContentResponse> {
	const page = Number(params.get("page") ?? "1");
	const perPage = Math.min(Number(params.get("per_page") ?? "100"), CORE_PAGE_SIZE);
	const [types, allTaxonomies] = await Promise.all([
		coreJson<Record<string, CoreType>>(request, "wp/v2/types", {
			context: "edit",
		}),
		coreJson<Record<string, CoreTaxonomy>>(request, "wp/v2/taxonomies", {
			context: "edit",
		}),
	]);
	const type = contentTypes(types).find((each) => each.slug === params.get("post_type"));
	if (!type) {
		return { items: [], total: 0, pages: 0, page, per_page: perPage };
	}
	const taxonomies = Object.values(allTaxonomies).filter((taxonomy) =>
		taxonomy.types.includes(type.slug),
	);
	const status = params.get("status") === "any" ? ALL_STATUSES.join(",") : "publish";
	const posts = await corePage<CorePost>(request, collectionRoute(type), {
		context: "edit",
		status,
		orderby: "id",
		order: "asc",
		per_page: String(perPage),
		page: String(page),
		_embed: "wp:featuredmedia",
		_fields: [FIELDS.post, ...taxonomies.map((taxonomy) => taxonomy.rest_base)].join(","),
	}).catch(async (error: unknown) => {
		const past = page > 1 ? await pastLastPage(error) : null;
		if (past) {
			discard(past);
			const total = await coreTotal(request, collectionRoute(type), { status });
			return { items: [], total, totalPages: Math.ceil(total / perPage) };
		}
		throw error;
	});
	const authors = await usersById(
		request,
		posts.items.map((post) => post.author ?? 0),
	);
	const terms = await postTerms(request, posts.items, taxonomies);
	const attachments = await postAttachments(request, posts.items);
	const siteName = posts.items.some(needsSiteName)
		? decodeEntities((await coreSettings(request)).title ?? "")
		: "";
	return {
		items: posts.items.map((post) =>
			pluginPost(post, authors, terms, siteName, attachments.get(post.id)),
		),
		total: posts.total,
		pages: posts.totalPages,
		page,
		per_page: perPage,
	};
}

async function answerMedia(
	request: CoreRequest,
	params: URLSearchParams,
): Promise<PluginMediaResponse> {
	const page = Number(params.get("page") ?? "1");
	const perPage = Number(params.get("per_page") ?? "100");
	const result = await pluginPage<CoreMedia>(
		request,
		"wp/v2/media",
		{ context: "edit", orderby: "id", order: "asc", _fields: FIELDS.media },
		page,
		perPage,
	);
	return {
		items: result.items.map(mediaItem),
		total: result.total,
		pages: result.totalPages,
		page,
		per_page: perPage,
	};
}

async function answerTaxonomies(request: CoreRequest): Promise<PluginTaxonomy[]> {
	const [types, all] = await Promise.all([
		coreJson<Record<string, CoreType>>(request, "wp/v2/types", {
			context: "edit",
		}),
		coreJson<Record<string, CoreTaxonomy>>(request, "wp/v2/taxonomies", {
			context: "edit",
		}),
	]);
	const postTypes = contentTypes(types);
	const contentTypeSlugs = new Set(postTypes.map((type) => type.slug));
	return inBatches(contentTaxonomies(all, postTypes), async (taxonomy) => {
		const terms = await coreAll<CoreTerm>(request, collectionRoute(taxonomy), {
			context: "edit",
			hide_empty: "false",
			orderby: "id",
			_fields: FIELDS.term,
		});
		return {
			name: taxonomy.slug,
			label: taxonomy.name,
			label_singular: taxonomy.labels?.singular_name,
			hierarchical: taxonomy.hierarchical,
			post_types: taxonomy.types.filter((type) => contentTypeSlugs.has(type)),
			terms: terms.map((term) => ({
				id: term.id,
				name: decodeEntities(term.name),
				slug: term.slug,
				description: term.description,
				parent: term.parent || null,
				count: term.count,
			})),
		};
	});
}

function menuItemType(type: string): PluginMenuItem["type"] {
	return type === "post_type" || type === "taxonomy" ? type : "custom";
}

function menuItem(item: CoreMenuItem): PluginMenuItem {
	const type = menuItemType(item.type);
	return {
		id: item.id,
		parent_id: item.parent || null,
		sort_order: item.menu_order,
		type,
		object: type === "custom" ? null : item.object,
		object_id: type === "custom" ? null : item.object_id,
		url: item.url,
		title: item.title.raw || plainText(item.title.rendered),
		target: item.target || null,
		classes: item.classes.filter(Boolean).join(" ") || null,
	};
}

async function answerMenus(request: CoreRequest): Promise<PluginMenu[]> {
	const all = await coreAll<CoreMenu>(request, "wp/v2/menus", {
		context: "edit",
		_fields: FIELDS.menu,
	});
	return inBatches(all, async (menu) => ({
		id: menu.id,
		name: menu.slug,
		label: menu.name,
		items: (
			await coreAll<CoreMenuItem>(request, "wp/v2/menu-items", {
				context: "edit",
				menus: String(menu.id),
				orderby: "menu_order",
				order: "asc",
				_fields: FIELDS.menuItem,
			})
		).map(menuItem),
	}));
}

async function mediaUrl(request: CoreRequest, id: number | undefined): Promise<string> {
	if (!id) return "";
	try {
		return (
			await coreJson<CoreMedia>(request, `wp/v2/media/${id}`, {
				_fields: "source_url",
			})
		).source_url;
	} catch (error) {
		if (error instanceof CoreResponseError && error.response.status === 404) {
			discard(error.response);
			return "";
		}
		throw error;
	}
}

async function answerOptions(request: CoreRequest): Promise<Record<string, unknown>> {
	const settings = await coreSettings(request);
	const [logoUrl, iconUrl] = await Promise.all([
		mediaUrl(request, settings.site_logo),
		mediaUrl(request, settings.site_icon),
	]);
	return {
		blogname: settings.title ?? "",
		blogdescription: settings.description ?? "",
		custom_logo: settings.site_logo || undefined,
		custom_logo_url: logoUrl,
		site_icon: settings.site_icon || undefined,
		site_icon_url: iconUrl,
	};
}

function pluginComment(comment: CoreComment): PluginComment | null {
	if (comment.status !== "approved" && comment.status !== "hold") return null;
	return {
		id: comment.id,
		post_id: comment.post,
		parent_id: comment.parent || null,
		author_name: comment.author_name,
		author_email: comment.author_email ?? "",
		body: plainText(comment.content.raw ?? comment.content.rendered),
		date_gmt: `${comment.date_gmt}Z`,
		status: comment.status === "approved" ? "approved" : "pending",
	};
}

async function answerComments(
	request: CoreRequest,
	params: URLSearchParams,
): Promise<{
	items: PluginComment[];
	total: number;
	pages: number;
	page: number;
	per_page: number;
}> {
	const page = Number(params.get("page") ?? "1");
	const perPage = Number(params.get("per_page") ?? "500");
	const result = await pluginPage<CoreComment>(
		request,
		"wp/v2/comments",
		{
			context: "edit",
			status: "all",
			type: "comment",
			orderby: "id",
			order: "asc",
			_fields: FIELDS.comment,
		},
		page,
		perPage,
	);
	return {
		items: result.items.map(pluginComment).filter((comment) => comment !== null),
		total: result.total,
		pages: result.totalPages,
		page,
		per_page: perPage,
	};
}

/**
 * Answer an EmDash Exporter endpoint from the core REST API. Errors from
 * WordPress come back as the response WordPress sent, so callers handle them
 * as they handle the plugin's.
 */
export async function fetchCoreApi(
	siteUrl: string,
	path: string,
	params: Record<string, string>,
	headers: Headers,
	timeoutMs: number,
	restRoute: boolean,
): Promise<Response> {
	const request: CoreRequest = { siteUrl, headers, restRoute, timeoutMs };
	const search = new URLSearchParams(params);
	try {
		switch (path) {
			case "analyze":
				return Response.json(await answerAnalyze(request));
			case "content":
				return Response.json(await answerContent(request, search));
			case "media":
				return Response.json(await answerMedia(request, search));
			case "taxonomies":
				return Response.json(await answerTaxonomies(request));
			case "menus":
				return Response.json(await answerMenus(request));
			case "options":
				return Response.json(await answerOptions(request));
			case "comments":
				return Response.json(await answerComments(request, search));
			default:
				return new Response(null, { status: 404, statusText: "Not Found" });
		}
	} catch (error) {
		if (error instanceof CoreResponseError) return error.response;
		throw error;
	}
}
