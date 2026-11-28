/**
 * WordPress Plugin execute import endpoint
 *
 * POST /_emdash/api/import/wordpress-plugin/execute
 *
 * Imports content from WordPress via EmDash Exporter plugin API.
 */

import type { APIRoute } from "astro";
import {
	ContentRepository,
	SchemaRegistry,
	type WxrCategory,
	type WxrPost,
	type WxrTag,
	type WxrTerm,
} from "emdash";
import { ulid } from "ulidx";
import type { z } from "zod";

import { requirePerm } from "#api/authorize.js";
import { apiError, apiSuccess, handleError } from "#api/error.js";
import { handleTaxonomyCreate } from "#api/handlers/taxonomies.js";
import { endImportWrite, importReplacingResponse } from "#api/import-write.js";
import { isParseError, parseBody } from "#api/parse.js";
import { wpPluginExecuteBody } from "#api/schemas.js";
import { BylineRepository } from "#db/repositories/byline.js";
import { type ImportSourceRecord, ImportSourceRepository } from "#db/repositories/import-source.js";
import { SeoRepository } from "#db/repositories/seo.js";
import { beginImportWrite } from "#import/activity.js";
import { importCommentsFromPlugin } from "#import/comments.js";
import { getSource, SiteChallengeError } from "#import/index.js";
import { importMenusFromPlugin } from "#import/menus.js";
import { importSiteSettings, parseSiteSettingsFromPlugin } from "#import/settings.js";
import {
	fetchPluginComments,
	fetchPluginCommentsPage,
	fetchPluginContentPage,
	fetchPluginMenus,
	fetchPluginOptions,
	fetchPluginTaxonomies,
} from "#import/sources/wordpress-plugin.js";
import { resolveAndValidateExternalUrl, SsrfError } from "#import/ssrf.js";
import type {
	ImportConfig,
	ImportResult,
	ImportSkippedItem,
	NormalizedItem,
	PostSeo,
} from "#import/types.js";
import {
	type ImportAuthor,
	resolveImportByline,
	sanitizeCollectionSlug,
	sanitizeFieldSlug,
} from "#import/utils.js";
import {
	attachPostTaxonomies,
	loadTaxonomyPlanFromDb,
	preImportWxrTaxonomies,
	type TaxonomyImportPlan,
} from "#import/wxr-taxonomies.js";
import type { FieldType } from "#schema/types.js";
import type { EmDashHandlers, EmDashManifest } from "#types";
import { chunks, SQL_BATCH_SIZE } from "#utils/chunks.js";
import { slugify } from "#utils/slugify.js";

import { resolveContentCreateLocale } from "../../../../../i18n/config.js";
import { importMediaWithProgress } from "../wordpress/media.js";

export const prerender = false;

export interface WpPluginImportConfig extends ImportConfig {
	/** Author mappings (WP author login -> EmDash user ID) */
	authorMappings?: Record<string, string | null>;
	/** Wizard toggles. Absent means enabled (older admins don't send them). */
	importMenus?: boolean;
	importSiteTitle?: boolean;
	importLogo?: boolean;
	importSeo?: boolean;
}

export interface WpPluginImportResponse {
	success: boolean;
	result?: ImportResult;
	error?: { message: string };
}

// =============================================================================
// Chunked mode (issue #475)
//
// A single-invocation import of a large site exceeds Cloudflare Worker
// resource limits (CPU time, subrequests). In chunked mode the admin drives
// the import as a loop of bounded requests: one WP content page per call,
// then paginated comments, then a small finalize step (menus + site
// identity). Cross-chunk state — the WP-ID -> EmDash-ID map, translation
// groups, comment threading roots — is accumulated by the client and sent
// back with each request, so the server stays stateless and an aborted
// import simply re-runs (skipExisting rebuilds the map while skipping work).
// =============================================================================

/** Posts per content chunk. 50 posts ≈ a few hundred D1 ops per invocation. */
const CONTENT_CHUNK_SIZE = 50;

interface ChunkCursor {
	postTypeIndex: number;
	page: number;
}

/** Per-chunk response payload: partial result + state the client must carry. */
interface ChunkResponse {
	success: boolean;
	result: ImportResult;
	done: boolean;
	cursor?: ChunkCursor;
	totalPages?: number;
	deferred?: number;
	chunk?: {
		idMap?: Record<string, { id: string; collection: string }>;
		translationGroups?: Record<string, string>;
		commentRoots?: Record<string, string>;
	};
}

function emptyImportResult(): ImportResult {
	return { success: true, imported: 0, skipped: 0, errors: [], byCollection: {} };
}

/** Record a failed step in the result. Bot challenges still abort the import. */
function reportStepError(result: ImportResult, title: string, error: unknown): void {
	if (error instanceof SiteChallengeError) throw error;
	console.warn(`[WP Plugin Import] ${title} failed:`, error);
	result.errors.push({ title, error: errorMessage(error) });
}

function errorMessage(error: unknown): string {
	return error instanceof Error && error.message ? error.message : String(error);
}

function parseIdMap(idMap: Record<string, { id: string; collection: string }> | undefined): {
	contentIdMap: Map<number, string>;
	collectionByWpId: Map<number, string>;
} {
	const contentIdMap = new Map<number, string>();
	const collectionByWpId = new Map<number, string>();
	for (const [key, value] of Object.entries(idMap ?? {})) {
		const wpId = Number(key);
		if (!Number.isFinite(wpId)) continue;
		contentIdMap.set(wpId, value.id);
		collectionByWpId.set(wpId, value.collection);
	}
	return { contentIdMap, collectionByWpId };
}

function serializeIdMap(
	contentIdMap: Map<number, string>,
	collectionByWpId: Map<number, string>,
): Record<string, { id: string; collection: string }> {
	const out: Record<string, { id: string; collection: string }> = {};
	for (const [wpId, id] of contentIdMap) {
		const collection = collectionByWpId.get(wpId);
		if (collection) out[String(wpId)] = { id, collection };
	}
	return out;
}

export const POST: APIRoute = async ({ request, locals }) => {
	const { emdash, user } = locals;

	const denied = requirePerm(user, "import:execute");
	if (denied) return denied;

	if (!emdash?.handleContentCreate) {
		return apiError("NOT_CONFIGURED", "EmDash not configured", 500);
	}

	const write = await beginImportWrite(emdash.db);
	if (!write) return importReplacingResponse();

	try {
		const emdashManifest = await emdash.getManifest();

		const body = await parseBody(request, wpPluginExecuteBody);
		if (isParseError(body)) return body;

		// SSRF: reject internal/private network targets. Uses DNS resolution
		// to catch hostnames that resolve to private addresses.
		try {
			await resolveAndValidateExternalUrl(body.url);
		} catch (e) {
			const msg = e instanceof SsrfError ? e.message : "Invalid URL";
			return apiError("SSRF_BLOCKED", msg, 400);
		}

		// eslint-disable-next-line typescript/no-unsafe-type-assertion -- Zod schema output narrowed to WpPluginImportConfig
		const config = body.config as unknown as WpPluginImportConfig;

		// Get the WordPress plugin source
		const source = getSource("wordpress-plugin");
		if (!source) {
			return apiError("NOT_CONFIGURED", "WordPress plugin source not available", 500);
		}

		// Build the list of post types to fetch
		const postTypes = Object.entries(config.postTypeMappings)
			.filter(([_, mapping]) => mapping.enabled)
			.map(([postType]) => postType);

		if (postTypes.length === 0) {
			return apiError("VALIDATION_ERROR", "No post types selected for import", 400);
		}

		console.log("[WP Plugin Import] Starting import for:", body.url);
		console.log("[WP Plugin Import] Post types:", postTypes);

		// Chunked mode: one bounded unit of work per invocation (issue #475).
		if (body.phase) {
			const chunk = await runImportPhase(emdash, body, config, postTypes, emdashManifest);
			return apiSuccess(chunk);
		}

		const importSource = new ImportSourceRepository(emdash.db, body.url);
		const stepErrors = emptyImportResult();

		// Pre-create taxonomy defs (for custom CPT taxonomies) and terms so
		// per-post assignments can attach.
		let taxonomyPlan: TaxonomyImportPlan | undefined;
		let taxonomyDefsCreated: string[] = [];
		try {
			const built = await buildTaxonomyPlan(
				emdash,
				body.url,
				body.token,
				config,
				importSource,
				stepErrors.errors,
			);
			taxonomyPlan = built.plan;
			taxonomyDefsCreated = built.defsCreated;
		} catch (e) {
			reportStepError(stepErrors, "Taxonomies", e);
		}

		// Import content (including drafts since we have auth)
		const { result, contentIdMap, collectionByWpId } = await importContent(
			source.fetchContent(
				{ type: "url", url: body.url, token: body.token },
				{ postTypes, includeDrafts: true },
			),
			config,
			emdash,
			emdashManifest,
			taxonomyPlan,
			undefined,
			importSource,
		);
		result.errors.unshift(...stepErrors.errors);

		// Import navigation menus, resolving item references through the
		// WP-post-ID -> EmDash-ID map collected during the content pass.
		if (config.importMenus !== false) {
			await importMenusInto(result, emdash, body.url, body.token, contentIdMap, importSource);
		}

		// Import comments into EmDash's native comments table, preserving
		// authors, dates, threading, and approval status.
		try {
			const comments = await fetchPluginComments(body.url, body.token);
			if (comments.length > 0) {
				const commentsResult = await importCommentsFromPlugin(
					comments,
					emdash.db,
					contentIdMap,
					collectionByWpId,
					undefined,
					importSource,
				);
				result.comments = {
					imported: commentsResult.imported,
					skipped: commentsResult.skipped,
				};
				for (const commentError of commentsResult.errors) {
					result.errors.push({
						title: `Comment: ${commentError.comment}`,
						error: commentError.error,
					});
				}
			}
		} catch (e) {
			reportStepError(result, "Comments", e);
		}

		// Apply site identity (title, tagline, logo, favicon) from the source
		// site's options, replacing the starter template's seed placeholders.
		await applySiteSettingsInto(result, emdash, body.url, body.token, config);
		result.success = result.errors.length === 0;

		if (taxonomyDefsCreated.length > 0) {
			result.taxonomiesCreated = taxonomyDefsCreated;
		}

		console.log("[WP Plugin Import] Import result:", JSON.stringify(result, null, 2));

		return apiSuccess({
			success: true,
			result,
		});
	} catch (error) {
		if (error instanceof SiteChallengeError) {
			return apiError("WP_SITE_CHALLENGE", error.message, 502);
		}
		return handleError(error, "Failed to import from WordPress", "WP_PLUGIN_IMPORT_ERROR");
	} finally {
		await endImportWrite(write);
	}
};

/**
 * Import navigation menus into `result`, resolving item references through
 * the WP-post-ID -> EmDash-ID map collected during the content pass.
 */
async function importMenusInto(
	result: ImportResult,
	emdash: EmDashHandlers,
	url: string,
	token: string,
	contentIdMap: Map<number, string>,
	importSource: ImportSourceRepository,
): Promise<void> {
	try {
		const menus = await fetchPluginMenus(url, token);
		if (menus.length > 0) {
			const menuResult = await importMenusFromPlugin(menus, emdash.db, contentIdMap, importSource);
			result.menus = {
				created: menuResult.menusCreated,
				items: menuResult.itemsCreated,
			};
			for (const menuError of menuResult.errors) {
				result.errors.push({ title: `Menu: ${menuError.menu}`, error: menuError.error });
			}
			for (const menu of menuResult.preexisting ?? []) {
				(result.skippedPreexisting ??= []).push(menuSkippedItem(menu));
			}
			for (const menu of menuResult.deleted ?? []) {
				(result.skippedTrashed ??= []).push(menuSkippedItem(menu));
			}
		}
	} catch (e) {
		reportStepError(result, "Menus", e);
	}
}

function menuSkippedItem(menu: { sourceId: string; label: string }): ImportSkippedItem {
	return { kind: "menu", sourceId: menu.sourceId, title: menu.label };
}

type ExecuteBody = z.infer<typeof wpPluginExecuteBody>;

/** Dispatch one chunk of work for the requested phase. Exported for tests. */
export async function runImportPhase(
	emdash: EmDashHandlers,
	body: ExecuteBody,
	config: WpPluginImportConfig,
	postTypes: string[],
	manifest: EmDashManifest,
): Promise<ChunkResponse> {
	const importSource = new ImportSourceRepository(emdash.db, body.url);
	switch (body.phase) {
		case "content":
			return runContentChunk(emdash, body, config, postTypes, manifest, importSource);
		case "comments":
			return runCommentsChunk(emdash, body, importSource);
		case "finalize":
			return runFinalizePhase(emdash, body, config, importSource);
		case undefined:
			throw new Error("runImportPhase called without a phase");
		default:
			body.phase satisfies never;
			throw new Error("Unknown import phase");
	}
}

/**
 * Import one page of one post type. The first chunk additionally runs the
 * taxonomy setup (def + term creation); later chunks only reload the
 * lookup maps from the database.
 */
async function runContentChunk(
	emdash: EmDashHandlers,
	body: ExecuteBody,
	config: WpPluginImportConfig,
	postTypes: string[],
	manifest: EmDashManifest,
	importSource: ImportSourceRepository,
): Promise<ChunkResponse> {
	const cursor = body.cursor ?? { postTypeIndex: 0, page: 1 };
	const postType = postTypes[cursor.postTypeIndex];
	if (!postType) {
		return { success: true, result: emptyImportResult(), done: true };
	}

	const isFirstChunk = cursor.postTypeIndex === 0 && cursor.page === 1;
	const stepErrors = emptyImportResult();
	let taxonomyPlan: TaxonomyImportPlan | undefined;
	let taxonomyDefsCreated: string[] = [];
	try {
		if (isFirstChunk) {
			const built = await buildTaxonomyPlan(
				emdash,
				body.url,
				body.token,
				config,
				importSource,
				stepErrors.errors,
			);
			taxonomyPlan = built.plan;
			taxonomyDefsCreated = built.defsCreated;
		} else {
			taxonomyPlan = await loadTaxonomyPlan(emdash, body.url, body.token, importSource);
		}
	} catch (e) {
		reportStepError(stepErrors, "Taxonomies", e);
	}

	const page = await fetchPluginContentPage({
		siteUrl: body.url,
		token: body.token,
		postType,
		page: cursor.page,
		perPage: CONTENT_CHUNK_SIZE,
		includeDrafts: true,
	});

	// Seed translation-group state from earlier chunks so a translation in
	// this page links to its sibling imported three chunks ago.
	const translationGroupMap = new Map(Object.entries(body.translationGroups ?? {}));

	const { result, contentIdMap, collectionByWpId, deferred } = await importContent(
		page.items,
		config,
		emdash,
		manifest,
		taxonomyPlan,
		translationGroupMap,
		importSource,
		{ deferTranslations: body.parallel === true },
	);
	result.errors.unshift(...stepErrors.errors);
	result.success = result.errors.length === 0;

	if (taxonomyDefsCreated.length > 0) {
		result.taxonomiesCreated = taxonomyDefsCreated;
	}

	// Advance: next page of this post type, first page of the next one,
	// or done. An empty last page (totalPages can shrink while paginating
	// a live site) still terminates because page >= totalPages.
	let next: ChunkCursor | undefined;
	if (cursor.page < page.totalPages) {
		next = { postTypeIndex: cursor.postTypeIndex, page: cursor.page + 1 };
	} else if (cursor.postTypeIndex + 1 < postTypes.length) {
		next = { postTypeIndex: cursor.postTypeIndex + 1, page: 1 };
	}

	return {
		success: true,
		result,
		done: next === undefined,
		cursor: next,
		totalPages: page.totalPages,
		...(deferred > 0 ? { deferred } : {}),
		chunk: {
			idMap: serializeIdMap(contentIdMap, collectionByWpId),
			translationGroups: Object.fromEntries(translationGroupMap),
		},
	};
}

/**
 * Import one page of comments (500 per page, ordered by WP comment ID so
 * parents precede children across pages). Requires the accumulated idMap
 * from the content phase; threading roots accumulate in `commentRoots`.
 */
async function runCommentsChunk(
	emdash: EmDashHandlers,
	body: ExecuteBody,
	importSource: ImportSourceRepository,
): Promise<ChunkResponse> {
	const page = body.cursor?.page ?? 1;
	const result = emptyImportResult();

	const { contentIdMap, collectionByWpId } = parseIdMap(body.idMap);
	const rootIds = new Map<number, string>();
	for (const [key, value] of Object.entries(body.commentRoots ?? {})) {
		const wpId = Number(key);
		if (Number.isFinite(wpId)) rootIds.set(wpId, value);
	}

	const { items, totalPages } = await fetchPluginCommentsPage(body.url, body.token, page);

	if (items.length > 0) {
		const commentsResult = await importCommentsFromPlugin(
			items,
			emdash.db,
			contentIdMap,
			collectionByWpId,
			rootIds,
			importSource,
		);
		result.comments = {
			imported: commentsResult.imported,
			skipped: commentsResult.skipped,
		};
		for (const commentError of commentsResult.errors) {
			result.errors.push({ title: `Comment: ${commentError.comment}`, error: commentError.error });
		}
		result.success = result.errors.length === 0;
	}

	const done = page >= totalPages;
	const commentRoots: Record<string, string> = {};
	for (const [wpId, id] of rootIds) commentRoots[String(wpId)] = id;

	return {
		success: true,
		result,
		done,
		cursor: done ? undefined : { postTypeIndex: 0, page: page + 1 },
		chunk: { commentRoots },
	};
}

/** Menus + site identity — small, runs as a single closing chunk. */
async function runFinalizePhase(
	emdash: EmDashHandlers,
	body: ExecuteBody,
	config: WpPluginImportConfig,
	importSource: ImportSourceRepository,
): Promise<ChunkResponse> {
	const result = emptyImportResult();
	const { contentIdMap } = parseIdMap(body.idMap);

	if (config.importMenus !== false) {
		await importMenusInto(result, emdash, body.url, body.token, contentIdMap, importSource);
	}

	await applySiteSettingsInto(result, emdash, body.url, body.token, config);

	result.success = result.errors.length === 0;
	return { success: true, result, done: true };
}

/** Fields that should be auto-created if they don't exist */
const IMPORT_FIELDS: Array<{
	slug: string;
	label: string;
	type: FieldType;
	check: (item: NormalizedItem) => boolean;
}> = [
	{
		slug: "title",
		label: "Title",
		type: "string",
		check: () => true,
	},
	{
		slug: "content",
		label: "Content",
		type: "portableText",
		check: () => true,
	},
	{
		slug: "excerpt",
		label: "Excerpt",
		type: "text",
		check: (item) => !!item.excerpt,
	},
	{
		slug: "featured_image",
		label: "Featured Image",
		type: "image",
		check: (item) => !!item.featuredImage,
	},
	{
		slug: "seo_title",
		label: "SEO Title",
		type: "string",
		check: (item) => !!extractSeo(item).title,
	},
	{
		slug: "seo_description",
		label: "SEO Description",
		type: "text",
		check: (item) => !!extractSeo(item).description,
	},
];

const SEO_FIELD_SLUGS = new Set(["seo_title", "seo_description"]);

const SEO_TITLE_LIMIT = 200;
const SEO_DESCRIPTION_LIMIT = 500;

function panelSeo(seo: PostSeo | undefined): PostSeo | undefined {
	const title = seo?.title && seo.title.length <= SEO_TITLE_LIMIT ? seo.title : undefined;
	const description =
		seo?.description && seo.description.length <= SEO_DESCRIPTION_LIMIT
			? seo.description
			: undefined;
	if (!title && !description) return undefined;
	return { ...(title ? { title } : {}), ...(description ? { description } : {}) };
}

/**
 * Coerce a WordPress meta value to an EmDash field type. WP postmeta is
 * stringly typed and inconsistent across posts (the same key can hold
 * "5", 5, "", or false). Returns `undefined` when the value can't
 * reasonably represent the target type — the caller drops it.
 */
export function coerceToFieldType(value: unknown, fieldType: string): unknown {
	switch (fieldType) {
		case "integer": {
			const n = typeof value === "number" ? value : Number(value);
			return Number.isInteger(n) ? n : undefined;
		}
		case "number": {
			const n = typeof value === "number" ? value : Number(value);
			return Number.isFinite(n) ? n : undefined;
		}
		case "boolean": {
			if (typeof value === "boolean") return value;
			if (value === 1 || value === "1" || value === "true" || value === "yes") return true;
			if (value === 0 || value === "0" || value === "false" || value === "no") return false;
			return undefined;
		}
		case "datetime": {
			if (typeof value !== "string" && typeof value !== "number") return undefined;
			const d = new Date(value);
			return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
		}
		case "json":
			// Anything serializes; objects/arrays pass through as-is
			return value;
		case "string":
		case "text":
		case "url":
		case "select":
		case "slug":
		case "reference":
			if (typeof value === "string") return value;
			if (typeof value === "number") return String(value);
			return undefined;
		default:
			// Complex types (image, portableText, repeater, multiSelect, file):
			// raw meta can't be coerced reliably -- pass through only if it
			// already has a non-primitive shape.
			return typeof value === "object" ? value : undefined;
	}
}

/**
 * ACF relationship, post object, user and taxonomy fields set to the object
 * return format give WP_Post, WP_User and WP_Term objects, and a user field's
 * default array format gives the user's email and profile. Exporters that
 * pass them through send a related post's content and password or a user's
 * password hash. Keep only the IDs.
 */
function reduceWordPressObjects(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(reduceWordPressObjects);
	if (typeof value !== "object" || value === null) return value;
	// eslint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed to non-null object above
	const record = value as Record<string, unknown>;
	if ("ID" in record && ("post_type" in record || "cap_key" in record || "user_email" in record)) {
		return record.ID;
	}
	if ("term_id" in record && "taxonomy" in record) return record.term_id;
	return Object.fromEntries(
		Object.entries(record).map(([key, entry]) => [key, reduceWordPressObjects(entry)]),
	);
}

/**
 * Pull the per-post SEO title/description out of the Yoast / Rank Math
 * blobs the plugin source stashes in `item.meta`. Empty strings mean "not
 * overridden for this post" (the plugin exports the raw meta values) and
 * are treated as absent.
 */
function pickSeoValue(blob: unknown, key: string): string | undefined {
	if (typeof blob !== "object" || blob === null) return undefined;
	// eslint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed to non-null object above
	const value = (blob as Record<string, unknown>)[key];
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function extractSeo(item: NormalizedItem): { title?: string; description?: string } {
	const yoast = item.meta?._yoast;
	const rankmath = item.meta?._rankmath;
	return {
		title: pickSeoValue(yoast, "title") ?? pickSeoValue(rankmath, "title"),
		description: pickSeoValue(yoast, "description") ?? pickSeoValue(rankmath, "description"),
	};
}

/**
 * Fetch the site's taxonomies from the plugin API and pre-create all terms,
 * reusing the WXR taxonomy machinery (same def-lookup, idempotency, and
 * collection-filter semantics).
 */
/** WP built-in taxonomies that either map to seeded defs or are not content taxonomies. */
const BUILTIN_TAXONOMIES = new Set(["category", "post_tag", "nav_menu", "post_format"]);

/** Mirrors NAME_PATTERN in the taxonomy handler -- names that fail stay in missingTaxonomies. */
const TAXONOMY_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * Create EmDash taxonomy defs for custom WP taxonomies (e.g. CPT taxonomies
 * like `company` or `plattform`) that don't exist yet, scoped to the
 * collections the enabled post-type mappings target. Returns the names of
 * the defs created. Runs before term pre-import so the terms and per-post
 * assignments flow through the existing machinery instead of being dropped
 * as `missingTaxonomies`.
 */
export async function ensureCustomTaxonomyDefs(
	db: EmDashHandlers["db"],
	taxonomies: Awaited<ReturnType<typeof fetchPluginTaxonomies>>,
	config: WpPluginImportConfig,
	errors?: ImportResult["errors"],
): Promise<string[]> {
	const created: string[] = [];
	for (const taxonomy of taxonomies) {
		if (BUILTIN_TAXONOMIES.has(taxonomy.name)) continue;
		if (taxonomy.terms.length === 0) continue;
		if (!TAXONOMY_NAME_PATTERN.test(taxonomy.name)) continue;

		// handleTaxonomyCreate's duplicate guard is locale-scoped; check
		// name-wide existence ourselves to stay idempotent on re-runs.
		const existing = await db
			.selectFrom("_emdash_taxonomy_defs")
			.select("id")
			.where("name", "=", taxonomy.name)
			.executeTakeFirst();
		if (existing) continue;

		// Scope the def to the collections the WP post types map onto.
		// Older plugin versions don't send post_types -> empty list = no
		// collection filter, which the term machinery treats as "any".
		const collections = (taxonomy.post_types ?? [])
			.map((postType) => config.postTypeMappings[postType])
			.filter((mapping) => mapping?.enabled)
			.map((mapping) => sanitizeCollectionSlug(mapping.collection));

		const result = await handleTaxonomyCreate(db, {
			name: taxonomy.name,
			label: taxonomy.label,
			labelSingular: taxonomy.label_singular,
			hierarchical: taxonomy.hierarchical,
			collections: [...new Set(collections)],
		});
		if (result.success) {
			created.push(taxonomy.name);
		} else {
			console.warn(
				`[WP Plugin Import] Could not create taxonomy '${taxonomy.name}':`,
				result.error.message,
			);
			errors?.push({ title: `Taxonomy: ${taxonomy.name}`, error: result.error.message });
		}
	}
	return created;
}

type PluginTaxonomies = Awaited<ReturnType<typeof fetchPluginTaxonomies>>;

interface SourceTerm {
	sourceId: string;
	taxonomy: string;
	slug: string;
}

function sourceTermsOf(taxonomies: PluginTaxonomies): SourceTerm[] {
	const terms: SourceTerm[] = [];
	for (const taxonomy of taxonomies) {
		if (taxonomy.name === "nav_menu" || taxonomy.name === "post_format") continue;
		const emdashTaxonomy = taxonomy.name === "post_tag" ? "tag" : taxonomy.name;
		for (const term of taxonomy.terms) {
			terms.push({ sourceId: String(term.id), taxonomy: emdashTaxonomy, slug: term.slug });
		}
	}
	return terms;
}

export async function buildTaxonomyPlan(
	emdash: EmDashHandlers,
	url: string,
	token: string,
	config: WpPluginImportConfig,
	importSource?: ImportSourceRepository,
	errors?: ImportResult["errors"],
): Promise<{ plan: TaxonomyImportPlan; defsCreated: string[] }> {
	const taxonomies = await fetchPluginTaxonomies(url, token);

	const defsCreated = await ensureCustomTaxonomyDefs(emdash.db, taxonomies, config, errors);

	const registered = importSource
		? await importSource.list("term")
		: new Map<string, ImportSourceRecord>();
	const categories: WxrCategory[] = [];
	const tags: WxrTag[] = [];
	const terms: WxrTerm[] = [];

	for (const taxonomy of taxonomies) {
		if (taxonomy.name === "nav_menu" || taxonomy.name === "post_format") continue;
		for (const term of taxonomy.terms) {
			if (registered.has(String(term.id))) continue;
			if (taxonomy.name === "category") {
				categories.push({ nicename: term.slug, name: term.name, description: term.description });
			} else if (taxonomy.name === "post_tag") {
				tags.push({ slug: term.slug, name: term.name, description: term.description });
			} else {
				terms.push({
					id: term.id,
					taxonomy: taxonomy.name,
					slug: term.slug,
					name: term.name,
					description: term.description,
				});
			}
		}
	}

	const plan = await preImportWxrTaxonomies(emdash.db, [], categories, tags, terms, undefined);
	if (!importSource) return { plan, defsCreated };

	const sourceTerms = sourceTermsOf(taxonomies);
	for (const term of sourceTerms) {
		if (registered.has(term.sourceId)) continue;
		const targetId = plan.termIdByNameAndSlug.get(term.taxonomy)?.get(term.slug);
		if (targetId) await importSource.register("term", term.sourceId, targetId, { completed: true });
	}
	await applyRegisteredTerms(emdash.db, plan, sourceTerms, registered);
	return { plan, defsCreated };
}

/**
 * The plan for a content chunk after the first: terms are already created,
 * so the lookup maps come from the database, with each registered source
 * term resolved to its CMS term even when the term was renamed there.
 */
async function loadTaxonomyPlan(
	emdash: EmDashHandlers,
	url: string,
	token: string,
	importSource: ImportSourceRepository,
): Promise<TaxonomyImportPlan> {
	const taxonomies = await fetchPluginTaxonomies(url, token);
	const plan = await loadTaxonomyPlanFromDb(emdash.db);
	await applyRegisteredTerms(
		emdash.db,
		plan,
		sourceTermsOf(taxonomies),
		await importSource.list("term"),
	);
	return plan;
}

/** Point each registered source term at its CMS term, or drop it when that term was deleted. */
async function applyRegisteredTerms(
	db: EmDashHandlers["db"],
	plan: TaxonomyImportPlan,
	sourceTerms: SourceTerm[],
	registered: Map<string, ImportSourceRecord>,
): Promise<void> {
	const registeredTargets = Array.from(registered.values(), (record) => record.targetId);
	const existingTargets = new Set<string>();
	for (const batch of chunks(registeredTargets, SQL_BATCH_SIZE)) {
		const rows = await db.selectFrom("taxonomies").select("id").where("id", "in", batch).execute();
		for (const row of rows) existingTargets.add(row.id);
	}

	let definitions: TaxonomyImportPlan | undefined;
	for (const term of sourceTerms) {
		const record = registered.get(term.sourceId);
		if (!record) continue;
		let bySlug = plan.termIdByNameAndSlug.get(term.taxonomy);
		if (!existingTargets.has(record.targetId)) {
			bySlug?.delete(term.slug);
			continue;
		}
		if (!bySlug) {
			bySlug = new Map();
			plan.termIdByNameAndSlug.set(term.taxonomy, bySlug);
		}
		bySlug.set(term.slug, record.targetId);
		if (!plan.collectionsByTaxonomy.has(term.taxonomy)) {
			definitions ??= await loadTaxonomyPlanFromDb(db);
			const collections = definitions.collectionsByTaxonomy.get(term.taxonomy);
			if (collections) plan.collectionsByTaxonomy.set(term.taxonomy, collections);
		}
	}
}

/**
 * Fetch the source site's options and apply its identity (title, tagline,
 * logo, favicon) as EmDash site settings, overwriting seed placeholders.
 * Logo/favicon files are side-loaded into media storage first; the later
 * full media pass dedupes them by content hash. Records the applied keys
 * and any failure in `result`.
 */
async function applySiteSettingsInto(
	result: ImportResult,
	emdash: EmDashHandlers,
	url: string,
	token: string,
	config: WpPluginImportConfig,
): Promise<void> {
	const wantTitle = config.importSiteTitle !== false;
	const wantLogo = config.importLogo !== false;
	if (!wantTitle && !wantLogo) {
		result.siteSettings = [];
		return;
	}
	try {
		result.siteSettings = await applySiteSettings(emdash, url, token, wantTitle, wantLogo, result);
	} catch (e) {
		reportStepError(result, "Site settings", e);
	}
}

async function applySiteSettings(
	emdash: EmDashHandlers,
	url: string,
	token: string,
	wantTitle: boolean,
	wantLogo: boolean,
	result: ImportResult,
): Promise<string[]> {
	const options = await fetchPluginOptions(url, token);
	const parsed = parseSiteSettingsFromPlugin(options);
	if (!wantTitle) {
		delete parsed.title;
		delete parsed.tagline;
	}
	if (!wantLogo) {
		delete parsed.logo;
		delete parsed.favicon;
	}

	const media: { logoMediaId?: string; faviconMediaId?: string } = {};
	if (emdash.storage && (parsed.logo?.url || parsed.favicon?.url)) {
		const attachments = [];
		if (parsed.logo?.url) {
			attachments.push({ id: parsed.logo.id, url: parsed.logo.url });
		}
		if (parsed.favicon?.url && parsed.favicon.url !== parsed.logo?.url) {
			attachments.push({ id: parsed.favicon.id, url: parsed.favicon.url });
		}
		const mediaResult = await importMediaWithProgress(
			attachments,
			emdash.db,
			emdash.storage,
			() => {},
		);
		for (const failed of mediaResult.failed) {
			result.errors.push({ title: `Site settings: ${failed.originalUrl}`, error: failed.error });
		}
		for (const item of mediaResult.imported) {
			if (item.originalUrl === parsed.logo?.url) {
				media.logoMediaId = item.mediaId;
			}
			if (item.originalUrl === parsed.favicon?.url) {
				media.faviconMediaId = item.mediaId;
			}
		}
	}

	const settingsResult = await importSiteSettings(parsed, emdash.db, true, media);
	for (const settingError of settingsResult.errors) {
		result.errors.push({
			title: `Site setting: ${settingError.setting}`,
			error: settingError.error,
		});
	}
	return settingsResult.applied;
}

/**
 * Adapt a NormalizedItem's taxonomy assignments to the WxrPost shape the
 * shared attach helper consumes.
 */
function toWxrAssignments(item: NormalizedItem): WxrPost {
	return {
		categories: item.categories ?? [],
		tags: item.tags ?? [],
		customTaxonomies: item.customTaxonomies
			? new Map(Object.entries(item.customTaxonomies))
			: undefined,
		meta: new Map(),
	};
}

/** Exported for tests (field auto-creation regression coverage). */
export async function importContent(
	items: AsyncIterable<NormalizedItem> | Iterable<NormalizedItem>,
	config: WpPluginImportConfig,
	emdash: EmDashHandlers,
	manifest: EmDashManifest,
	taxonomyPlan: TaxonomyImportPlan | undefined,
	seedTranslationGroups?: Map<string, string>,
	importSource?: ImportSourceRepository,
	options: { deferTranslations?: boolean } = {},
): Promise<{
	result: ImportResult;
	contentIdMap: Map<number, string>;
	collectionByWpId: Map<number, string>;
	deferred: number;
}> {
	const result: ImportResult = {
		success: true,
		imported: 0,
		skipped: 0,
		errors: [],
		byCollection: {},
	};

	// WP post ID -> EmDash content ID, used to resolve menu item references
	const contentIdMap = new Map<number, string>();

	// WP post ID -> EmDash collection slug, used by the comment import
	const collectionByWpId = new Map<number, string>();

	// Create content repository for checking existing items
	const contentRepo = new ContentRepository(emdash.db);
	const bylineRepo = new BylineRepository(emdash.db);
	const bylineCache = new Map<string, string>();
	const schemaRegistry = new SchemaRegistry(emdash.db);

	// Track which (collection, field) pairs have been ensured. Keyed per
	// field, not per collection: a field like seo_title may first be
	// needed by the 30th item, and gating on the first item would skip it.
	const ensuredFields = new Set<string>();

	const seoRepo = new SeoRepository(emdash.db);
	const seoEnabled = new Map<string, Promise<boolean>>();
	const usesSeoPanel = (collection: string, item: NormalizedItem): Promise<boolean> => {
		if (config.importSeo === false || !item.seo) return Promise.resolve(false);
		let enabled = seoEnabled.get(collection);
		if (!enabled) {
			enabled = seoRepo.isEnabled(collection);
			seoEnabled.set(collection, enabled);
		}
		return enabled;
	};

	// Field slug -> type per collection, for mapping custom meta/ACF onto
	// real fields (and coercing values to the field's type)
	const fieldTypesByCollection = new Map<string, Map<string, string>>();

	// Track source translationGroup -> EmDash item ID for translation linking.
	// Maps source-side translation group ID to the EmDash ID of the first item
	// imported for that group (the default-locale item). The chunked import
	// seeds this from earlier chunks so groups can span page boundaries.
	const translationGroupMap = seedTranslationGroups ?? new Map<string, string>();

	let bylineTurn: Promise<unknown> = Promise.resolve();
	const bylineFor = (author: ImportAuthor): Promise<string | undefined> => {
		const turn = bylineTurn.then(() =>
			resolveImportByline(author, bylineRepo, bylineCache, importSource),
		);
		bylineTurn = turn.catch(() => undefined);
		return turn;
	};

	const mappedAuthorId = (item: NormalizedItem): string | undefined => {
		if (!config.authorMappings || !item.author) return undefined;
		return config.authorMappings[item.author] ?? undefined;
	};

	const authorOf = (item: NormalizedItem): ImportAuthor => ({
		login: item.author,
		name: item.authorName,
		slug: item.authorSlug,
		userId: mappedAuthorId(item),
	});

	const work: Array<{ item: NormalizedItem; collection: string; slug: string }> = [];
	let deferred = 0;

	try {
		for await (const item of items) {
			console.log("[WP Plugin Import] Processing item:", {
				sourceId: item.sourceId,
				title: item.title,
				postType: item.postType,
				status: item.status,
				contentBlocks: Array.isArray(item.content) ? item.content.length : 0,
				featuredImage: item.featuredImage,
				locale: item.locale,
				translationGroup: item.translationGroup,
			});

			const mapping = config.postTypeMappings[item.postType];

			// Unmapped or disabled post types are not part of the import.
			if (!mapping || !mapping.enabled) {
				continue;
			}

			if (options.deferTranslations && item.translationGroup) {
				deferred++;
				continue;
			}

			const collection = sanitizeCollectionSlug(mapping.collection);

			// Check if collection exists in manifest
			if (!manifest?.collections[collection]) {
				result.errors.push({
					title: item.title || "Untitled",
					error: `Collection "${collection}" does not exist`,
				});
				continue;
			}

			try {
				// Ensure required fields exist in the collection schema. Checked
				// per field and item (not once per collection): whether a field
				// is needed depends on the item — the first post may have no SEO
				// override while a later one does. Done for each window of posts
				// before any of them is written, so posts written at the same time
				// never create the same field.
				for (const field of IMPORT_FIELDS) {
					if (
						SEO_FIELD_SLUGS.has(field.slug) &&
						(config.importSeo === false || (await usesSeoPanel(collection, item)))
					) {
						continue;
					}
					const ensureKey = `${collection}:${field.slug}`;
					if (ensuredFields.has(ensureKey) || !field.check(item)) continue;
					ensuredFields.add(ensureKey);
					const existingField = await schemaRegistry.getField(collection, field.slug);
					if (!existingField) {
						console.log(
							`[WP Plugin Import] Creating missing field "${field.slug}" in collection "${collection}"`,
						);
						try {
							await schemaRegistry.createField(collection, {
								slug: field.slug,
								label: field.label,
								type: field.type,
								required: false,
							});
							fieldTypesByCollection.get(collection)?.set(field.slug, field.type);
						} catch (e) {
							// Field might already exist from concurrent creation
							console.log(
								`[WP Plugin Import] Field "${field.slug}" creation skipped:`,
								e instanceof Error ? e.message : e,
							);
						}
					}
				}
			} catch (error) {
				console.error(`Import error for "${item.title || "Untitled"}":`, error);
				result.errors.push({
					title: item.title || "Untitled",
					error: error instanceof Error && error.message ? error.message : "Failed to import item",
				});
				continue;
			}

			work.push({
				item,
				collection,
				slug: item.slug || slugify(item.title || `post-${item.sourceId}`),
			});
			// oxlint-disable-next-line no-await-in-loop -- one window of posts at a time keeps memory bounded
			if (work.length === CONTENT_CHUNK_SIZE) await importWindow(work.splice(0));
		}
	} finally {
		await importWindow(work.splice(0));
	}

	async function importItem({
		item,
		collection,
		slug,
	}: {
		item: NormalizedItem;
		collection: string;
		slug: string;
	}): Promise<void> {
		try {
			// Load the collection's field types once, so custom meta / ACF
			// values can land in matching schema fields (created by the
			// prepare step or already present).
			let fieldTypes = fieldTypesByCollection.get(collection);
			if (!fieldTypes) {
				fieldTypes = new Map<string, string>();
				const collectionDef = await schemaRegistry.getCollection(collection);
				if (collectionDef) {
					for (const field of await schemaRegistry.listFields(collectionDef.id)) {
						fieldTypes.set(field.slug, field.type);
					}
				}
				fieldTypesByCollection.set(collection, fieldTypes);
			}

			const sourceId = String(item.sourceId);
			const skippedItem: ImportSkippedItem = {
				kind: "post",
				sourceId,
				title: item.title || "Untitled",
				collection,
				slug,
			};
			const trackExisting = (
				existingId: string,
				inCollection = collection,
				{ translations = true } = {},
			) => {
				if (translations && item.translationGroup) {
					translationGroupMap.set(item.translationGroup, existingId);
				}
				// Menus and comments may reference this post even when we skip it
				const wpId = Number(item.sourceId);
				if (Number.isFinite(wpId)) {
					contentIdMap.set(wpId, existingId);
					collectionByWpId.set(wpId, inCollection);
				}
			};
			const attachTaxonomies = async (
				entryId: string,
				inCollection = collection,
				complete = true,
			): Promise<void> => {
				if (!taxonomyPlan) return;
				try {
					const attached = await attachPostTaxonomies(
						emdash.db,
						inCollection,
						entryId,
						toWxrAssignments(item),
						taxonomyPlan,
					);
					if (attached > 0) {
						result.taxonomyAssignments = (result.taxonomyAssignments ?? 0) + attached;
					}
					if (complete) await importSource?.markCompleted("post", sourceId);
				} catch (e) {
					console.warn(`[WP Plugin Import] Taxonomy attach failed for "${slug}":`, e);
					result.errors.push({
						title: item.title || "Untitled",
						error: `Taxonomy assignment failed: ${errorMessage(e)}`,
					});
				}
			};

			// Preserve original dates from the source
			const itemDateTime = item.date?.getTime();
			const createdAt =
				itemDateTime !== undefined && !Number.isNaN(itemDateTime)
					? item.date.toISOString()
					: undefined;

			const scheduleIfFuture = async (entryId: string, inCollection: string): Promise<boolean> => {
				if (item.status !== "future" || !createdAt || Date.parse(createdAt) <= Date.now()) {
					return true;
				}
				const scheduled = await emdash.handleContentSchedule(inCollection, entryId, createdAt);
				if (!scheduled.success) {
					result.errors.push({
						title: item.title || "Untitled",
						error: `Imported as draft but failed to schedule: ${scheduled.error?.message ?? "Unknown error"}`,
					});
				}
				return scheduled.success;
			};

			// The post is completed only once it is scheduled, so a rerun schedules
			// one whose run stopped in between.
			const finishPost = async (entryId: string, inCollection = collection): Promise<void> => {
				const scheduled = await scheduleIfFuture(entryId, inCollection);
				await attachTaxonomies(entryId, inCollection, scheduled);
			};

			const recordedCollection = (record: ImportSourceRecord): string =>
				record.collection && manifest.collections[record.collection]
					? record.collection
					: collection;

			const settleRegistered = async (record: ImportSourceRecord): Promise<void> => {
				result.skipped++;
				const inCollection = recordedCollection(record);
				const target = await contentRepo.findByIdIncludingTrashed(inCollection, record.targetId);
				if (record.preexisting) {
					(result.skippedPreexisting ??= []).push(skippedItem);
					if (target && !target.deletedAt) {
						trackExisting(target.id, inCollection, { translations: false });
					}
					return;
				}
				if (!target || target.deletedAt) {
					(result.skippedTrashed ??= []).push(skippedItem);
					return;
				}
				trackExisting(target.id, inCollection);
				if (!record.completed) await finishPost(target.id, inCollection);
			};

			const settleChanged = async (): Promise<void> => {
				const changed = await importSource?.get("post", sourceId);
				if (!changed) return;
				if (changed.pending) {
					result.skipped++;
					return;
				}
				await settleRegistered(changed);
			};

			const registered = await importSource?.get("post", sourceId);
			let pendingId: string | undefined;
			let slugTaken = false;
			if (registered?.preexisting && importSource && config.skipExisting) {
				const others = await importSource.findOthersAt("post", registered.targetId, sourceId);
				const owner = others.find(
					(other) => !other.preexisting || Number(other.sourceId) < Number(sourceId),
				);
				if (owner) {
					const ownId = ulid();
					if (
						!(await importSource.reclaim("post", sourceId, registered.targetId, ownId, {
							collection,
						}))
					) {
						await settleChanged();
						return;
					}
					pendingId = ownId;
				}
			}
			if (registered?.preexisting && !pendingId) {
				await settleRegistered(registered);
				return;
			}
			if (registered?.pending) {
				const inCollection = recordedCollection(registered);
				const target = await contentRepo.findByIdIncludingTrashed(
					inCollection,
					registered.targetId,
				);
				if (target) {
					// A run that died after creating the row may have left the
					// bylines unwritten; the write replaces.
					if (!target.deletedAt) {
						const bylineId = await bylineFor(authorOf(item));
						if (bylineId) {
							await bylineRepo.setContentBylines(inCollection, target.id, [{ bylineId }]);
						}
					}
					await importSource?.confirm("post", sourceId);
					await importSource?.markWritten("post", sourceId);
				} else {
					pendingId = registered.targetId;
				}
			}
			if (registered && !pendingId) {
				await settleRegistered(registered);
				return;
			}

			// Check if already exists (idempotency) — locale-aware lookup
			if (config.skipExisting && !slugTaken) {
				const existing = importSource
					? await contentRepo.findBySlugIncludingTrashed(
							collection,
							slug,
							storedLocale(item.locale),
						)
					: await contentRepo.findBySlug(collection, slug, storedLocale(item.locale));
				if (existing) {
					if (existing.id === pendingId) {
						result.skipped++;
						return;
					}
					if (!importSource) {
						result.skipped++;
						trackExisting(existing.id);
						return;
					}
					if ((await importSource.findOthersAt("post", existing.id, sourceId)).length > 0) {
						slugTaken = true;
					} else {
						if (!pendingId) {
							await importSource.registerPreexisting("post", sourceId, existing.id, { collection });
						} else if (
							!(await importSource.settlePreexisting("post", sourceId, pendingId, existing.id))
						) {
							await settleChanged();
							return;
						}
						const owner = (await importSource.findOthersAt("post", existing.id, sourceId)).find(
							(other) => !other.preexisting || Number(other.sourceId) < Number(sourceId),
						);
						if (!owner) {
							result.skipped++;
							(result.skippedPreexisting ??= []).push(skippedItem);
							if (!existing.deletedAt) {
								trackExisting(existing.id, collection, { translations: false });
							}
							return;
						}
						const ownId = ulid();
						if (
							!(await importSource.reclaim("post", sourceId, existing.id, ownId, { collection }))
						) {
							await settleChanged();
							return;
						}
						pendingId = ownId;
						slugTaken = true;
					}
				}
			}
			let entrySlug = slug;
			if (slugTaken) {
				const withId = `${slug}-${item.sourceId}`;
				entrySlug = withId;
				for (let next = 2; ; next++) {
					// oxlint-disable-next-line no-await-in-loop -- each lookup depends on the last
					const holder = await contentRepo.findBySlugIncludingTrashed(
						collection,
						entrySlug,
						storedLocale(item.locale),
					);
					if (!holder || holder.id === pendingId) break;
					entrySlug = `${withId}-${next}`;
				}
			}

			// Map WordPress status to EmDash status
			const status = mapStatus(item.status);

			// Build data object - add all applicable fields
			const data: Record<string, unknown> = {};

			// Add standard fields
			data.title = item.title || "Untitled";
			data.content = item.content;

			if (item.excerpt) {
				data.excerpt = item.excerpt;
			}
			if (item.featuredImage) {
				data.featured_image = item.featuredImage;
				console.log("[WP Plugin Import] Adding featured_image:", item.featuredImage);
			}

			const seoPanel = await usesSeoPanel(collection, item);
			const panelValues = seoPanel ? panelSeo(item.seo) : undefined;
			if (config.importSeo !== false && !seoPanel) {
				const seo = extractSeo(item);
				if (seo.title) {
					data.seo_title = seo.title;
				}
				if (seo.description) {
					data.seo_description = seo.description;
				}
			}

			// Map ACF values and custom meta onto schema fields with the same
			// (sanitized) slug — the same sanitization the analysis applied
			// when suggesting the fields, so keys like `event-date` land in
			// the `event_date` field the prepare step created. Values without
			// a matching field are dropped -- the user controls the schema,
			// we don't invent fields per meta key. Values are coerced to the
			// field's type (the analysis inferred it from ONE sample; real
			// values vary) and dropped when incoercible, so one odd meta
			// value can't fail the whole item.
			const assignMetaValue = (key: string, value: unknown) => {
				if (value === null || value === "") return;
				const fieldSlug = sanitizeFieldSlug(key);
				const fieldType = fieldTypes.get(fieldSlug);
				if (!fieldType || fieldSlug in data) return;
				const coerced = coerceToFieldType(value, fieldType);
				if (coerced !== undefined) {
					data[fieldSlug] = coerced;
				}
			};
			const acf = item.meta?._acf;
			if (typeof acf === "object" && acf !== null) {
				for (const [key, value] of Object.entries(acf)) {
					assignMetaValue(key, reduceWordPressObjects(value));
				}
			}
			if (item.meta) {
				for (const [key, value] of Object.entries(item.meta)) {
					// Underscore keys are WP-internal or handled above (_acf/_yoast/_rankmath)
					if (key.startsWith("_")) continue;
					assignMetaValue(key, value);
				}
			}

			const authorId = mappedAuthorId(item);
			const bylineId = await bylineFor(authorOf(item));

			// Resolve translation link: if this item has a translationGroup and
			// we've already imported another item in the same group, link them.
			let translationOf: string | undefined;
			if (item.translationGroup) {
				const existingGroupItem = translationGroupMap.get(item.translationGroup);
				if (existingGroupItem) {
					translationOf = existingGroupItem;
				}
			}

			const publishedAt = status === "published" && createdAt ? createdAt : undefined;

			// The registry row comes first, so a run that dies before the item
			// exists, or before the row is confirmed, is finished by the next run
			// instead of mistaken for an item the CMS already had. Claiming keeps
			// a row another run wrote in the meantime instead of replacing it.
			let entryId = pendingId;
			if (importSource && !entryId) {
				const ownId = ulid();
				const claimed = await importSource.claim("post", sourceId, ownId, { collection });
				if (claimed.targetId !== ownId) {
					// Another run registered the item after our lookup. A pending row
					// is still being written there, and a later run finishes it if
					// that run dies; its id isn't a post yet, so nothing links to it.
					if (claimed.pending) {
						result.skipped++;
					} else {
						await settleRegistered(claimed);
					}
					return;
				}
				entryId = ownId;
			}

			const createResult = await emdash.handleContentCreate(collection, {
				id: entryId,
				data,
				slug: entrySlug,
				status,
				authorId,
				bylines: bylineId ? [{ bylineId }] : undefined,
				locale: item.locale,
				translationOf,
				createdAt,
				publishedAt,
				...(panelValues ? { seo: panelValues } : {}),
			});

			if (createResult.success) {
				result.imported++;
				result.byCollection[collection] = (result.byCollection[collection] || 0) + 1;

				// eslint-disable-next-line typescript/no-unsafe-type-assertion -- create handler returns { item, _rev }
				const createdData = createResult.data as { item?: { id?: string } } | undefined;
				const createdId = createdData?.item?.id;

				if (createdId) {
					const wpId = Number(item.sourceId);
					if (Number.isFinite(wpId)) {
						contentIdMap.set(wpId, createdId);
						collectionByWpId.set(wpId, collection);
					}

					// A post is completed only once its terms are attached, so a
					// rerun finishes one interrupted in between.
					await importSource?.confirm("post", sourceId);
					await finishPost(createdId);
				}

				// Track translation group: first item in a group establishes the mapping
				if (item.translationGroup && !translationGroupMap.has(item.translationGroup) && createdId) {
					translationGroupMap.set(item.translationGroup, createdId);
				}

				if (createdId) await importSource?.markWritten("post", sourceId);
			} else {
				result.errors.push({
					title: item.title || "Untitled",
					error:
						typeof createResult.error === "object" && createResult.error !== null
							? (createResult.error as { message?: string }).message || "Unknown error"
							: String(createResult.error),
				});
			}
		} catch (error) {
			console.error(`Import error for "${item.title || "Untitled"}":`, error);
			result.errors.push({
				title: item.title || "Untitled",
				error: error instanceof Error && error.message ? error.message : "Failed to import item",
			});
		}
	}

	// Posts that share a translation group or a slug go in the same queue, in
	// source order: the second of each pair depends on what the first wrote.
	async function importWindow(window: typeof work): Promise<void> {
		await eachQueue(
			inQueues(window, ({ item, collection, slug }) => [
				`slug:${collection}:${slug}:${storedLocale(item.locale)}`,
				...(item.translationGroup ? [`group:${item.translationGroup}`] : []),
			]),
			POSTS_AT_ONCE,
			importItem,
		);
	}

	if (taxonomyPlan && taxonomyPlan.missingTaxonomies.length > 0) {
		result.missingTaxonomies = taxonomyPlan.missingTaxonomies;
	}

	result.success = result.errors.length === 0;
	return { result, contentIdMap, collectionByWpId, deferred };
}

function storedLocale(locale: string | undefined): string {
	try {
		return resolveContentCreateLocale(locale);
	} catch {
		return locale ?? "";
	}
}

/** A Worker request opens at most six connections to D1 at the same time. */
const POSTS_AT_ONCE = 6;

function inQueues<T>(entries: T[], keysOf: (entry: T) => string[]): T[][] {
	const parent = entries.map((_, index) => index);
	const root = (index: number): number => {
		let current = index;
		while (parent[current] !== current) current = parent[current]!;
		parent[index] = current;
		return current;
	};
	const firstWithKey = new Map<string, number>();
	entries.forEach((entry, index) => {
		for (const key of keysOf(entry)) {
			const first = firstWithKey.get(key);
			if (first === undefined) firstWithKey.set(key, index);
			else parent[root(index)] = root(first);
		}
	});
	const queues = new Map<number, T[]>();
	entries.forEach((entry, index) => {
		const queue = queues.get(root(index));
		if (queue) queue.push(entry);
		else queues.set(root(index), [entry]);
	});
	return [...queues.values()];
}

async function eachQueue<T>(
	queues: T[][],
	limit: number,
	run: (entry: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	const lane = async () => {
		while (next < queues.length) {
			const queue = queues[next++]!;
			// oxlint-disable-next-line no-await-in-loop -- a queue's entries depend on each other
			for (const entry of queue) await run(entry);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, queues.length) }, lane));
}

function mapStatus(wpStatus: string | undefined): string {
	switch (wpStatus) {
		case "publish":
			return "published";
		case "draft":
			return "draft";
		case "pending":
			return "draft";
		case "private":
			return "draft";
		default:
			return "draft";
	}
}
