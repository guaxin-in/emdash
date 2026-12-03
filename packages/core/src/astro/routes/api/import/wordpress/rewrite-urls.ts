/**
 * WordPress URL rewrite endpoint
 *
 * POST /_emdash/api/import/wordpress/rewrite-urls
 *
 * Rewrites old WordPress media URLs in Portable Text content
 * to point to newly imported EmDash media URLs.
 *
 * Handles URL variants (e.g., image.jpg vs image.jpg?w=200) by matching
 * on the base URL path without query parameters.
 */

import type { APIRoute } from "astro";
import { sql } from "kysely";

import { requirePerm } from "#api/authorize.js";
import { apiError, apiSuccess, handleError } from "#api/error.js";
import { endImportWrite, importReplacingResponse } from "#api/import-write.js";
import { isParseError, parseBody } from "#api/parse.js";
import { wpRewriteUrlsBody } from "#api/schemas.js";
import { decodeCursor, encodeCursor, InvalidCursorError } from "#db/repositories/types.js";
import { validateIdentifier } from "#db/validate.js";
import { beginImportWrite } from "#import/activity.js";
import { normalizeMediaValue } from "#media/normalize.js";
import type { MediaProvider } from "#media/types.js";
import { markContentMediaUsageCollectionStaleSafely } from "#media/usage/content-refresh.js";
import type { EmDashHandlers } from "#types";

import {
	buildBaseUrlMap,
	extractMediaUrl,
	findMatchingUrl,
	rewritePortableTextUrls,
	rewriteStringUrls,
} from "./rewrite-url-helpers.js";
import type { PortableTextBlock } from "./rewrite-url-helpers.js";

export interface RewriteUrlsResult {
	/** Total items updated */
	updated: number;
	/** Updates by collection */
	byCollection: Record<string, number>;
	/** URLs that were rewritten */
	urlsRewritten: number;
	/** Any errors encountered */
	errors: Array<{ collection: string; id: string; error: string }>;
	/** False when rows remain; send `nextCursor` back to continue */
	done: boolean;
	nextCursor?: string;
}

export interface RewriteUrlsPage {
	/** `null` starts a batched rewrite; a `nextCursor` continues one */
	cursor?: string | null;
	/** Rows visited per call */
	limit?: number;
}

const DEFAULT_REWRITE_BATCH = 100;
const MAX_REWRITE_BATCH = 500;

export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
	const { emdash, user } = locals;

	if (!emdash?.db) {
		return apiError("NO_DB", "Database not initialized", 500);
	}

	const denied = requirePerm(user, "import:execute");
	if (denied) return denied;

	const write = await beginImportWrite(emdash.db);
	if (!write) return importReplacingResponse();

	try {
		const body = await parseBody(request, wpRewriteUrlsBody);
		if (isParseError(body)) return body;

		const urlEntries = Object.entries(body.urlMap);
		if (urlEntries.length === 0) {
			return apiSuccess({
				updated: 0,
				byCollection: {},
				urlsRewritten: 0,
				errors: [],
				done: true,
			});
		}

		const getProvider = (id: string) => emdash.getMediaProvider(id);
		const page =
			body.cursor !== undefined || body.limit !== undefined
				? { cursor: body.cursor, limit: body.limit }
				: undefined;
		const result = await rewriteUrls(
			emdash.db,
			body.urlMap,
			getProvider,
			body.collections,
			undefined,
			page,
		);

		return apiSuccess(result);
	} catch (error) {
		if (error instanceof InvalidCursorError) {
			return apiError("INVALID_CURSOR", "Invalid cursor", 400);
		}
		return handleError(error, "Failed to rewrite URLs", "REWRITE_ERROR");
	} finally {
		await endImportWrite(write);
	}
};

const INTERNAL_MEDIA_PREFIX = "/_emdash/api/media/file/";

/** A media value written as external although its `src` is a file of the library. */
function isUnresolvedInternalMedia(value: string): boolean {
	try {
		// eslint-disable-next-line typescript/no-unsafe-type-assertion -- shape validated below
		const parsed = JSON.parse(value) as { provider?: unknown; src?: unknown } | null;
		return (
			parsed?.provider === "external" &&
			typeof parsed.src === "string" &&
			parsed.src.startsWith(INTERNAL_MEDIA_PREFIX)
		);
	} catch {
		return false;
	}
}

export async function rewriteUrls(
	db: NonNullable<EmDashHandlers["db"]>,
	urlMap: Record<string, string>,
	getProvider: (id: string) => MediaProvider | undefined,
	collections?: string[],
	markUsageCollectionStale: typeof markContentMediaUsageCollectionStaleSafely = markContentMediaUsageCollectionStaleSafely,
	page?: RewriteUrlsPage,
): Promise<RewriteUrlsResult> {
	const { SchemaRegistry } = await import("#schema/registry.js");
	const registry = new SchemaRegistry(db);

	const result: RewriteUrlsResult = {
		updated: 0,
		byCollection: {},
		urlsRewritten: 0,
		errors: [],
		done: true,
	};
	const staleMarkedCollections = new Set<string>();
	const staleMarkFailedCollections = new Set<string>();
	const markCollectionStale = async (collectionSlug: string): Promise<void> => {
		if (staleMarkedCollections.has(collectionSlug)) return;
		const marked = await markUsageCollectionStale(db, collectionSlug, "CONTENT_USAGE_STALE");
		if (marked) {
			staleMarkedCollections.add(collectionSlug);
			staleMarkFailedCollections.delete(collectionSlug);
		} else {
			staleMarkFailedCollections.add(collectionSlug);
		}
	};

	// Build base URL map for flexible matching
	const baseMap = buildBaseUrlMap(urlMap);

	// Get all collections or filter to specified ones
	const allCollections = await registry.listCollections();
	const targetCollections = collections?.length
		? allCollections.filter((c) => collections.includes(c.slug))
		: allCollections;

	const start = page?.cursor ? decodeCursor(page.cursor) : undefined;
	let startIndex = 0;
	if (start) {
		startIndex = targetCollections.findIndex((c) => c.slug === start.orderValue);
		if (startIndex === -1) startIndex = targetCollections.length;
	}
	let remaining = page
		? Math.min(Math.max(page.limit ?? DEFAULT_REWRITE_BATCH, 1), MAX_REWRITE_BATCH)
		: Infinity;

	try {
		for (const [index, collection] of targetCollections.entries()) {
			if (index < startIndex) continue;
			if (remaining <= 0) {
				result.done = false;
				result.nextCursor = encodeCursor(collection.slug, "");
				break;
			}
			// Get fields that might contain URLs
			const fields = await registry.listFields(collection.id);
			const portableTextFields = fields.filter((f) => f.type === "portableText");
			const stringFields = fields.filter((f) => ["text", "string"].includes(f.type));
			// Image and file fields store URLs directly as TEXT
			const mediaFields = fields.filter((f) => ["image", "file"].includes(f.type));

			if (portableTextFields.length === 0 && stringFields.length === 0 && mediaFields.length === 0)
				continue;

			// Get table name
			validateIdentifier(collection.slug, "collection slug");
			const tableName = `ec_${collection.slug}`;

			try {
				const afterId = index === startIndex && start ? start.id : "";
				const rows = page
					? await sql<{ id: string; [key: string]: unknown }>`
						SELECT * FROM ${sql.ref(tableName)}
						WHERE deleted_at IS NULL AND id > ${afterId}
						ORDER BY id
						LIMIT ${remaining + 1}
					`.execute(db)
					: await sql<{ id: string; [key: string]: unknown }>`
						SELECT * FROM ${sql.ref(tableName)}
						WHERE deleted_at IS NULL
					`.execute(db);
				if (rows.rows.length > remaining) {
					rows.rows.length = remaining;
					result.done = false;
					result.nextCursor = encodeCursor(collection.slug, rows.rows.at(-1)!.id);
				}
				remaining -= rows.rows.length;

				for (const row of rows.rows) {
					let rowUpdated = false;
					const updates: Record<string, unknown> = {};
					let rowUrlsRewritten = 0;

					// Handle Portable Text fields - parse JSON and rewrite URLs in blocks
					for (const field of portableTextFields) {
						const value = row[field.slug];
						if (!value || typeof value !== "string") continue;

						try {
							// eslint-disable-next-line typescript/no-unsafe-type-assertion -- JSON.parse returns unknown; validated by Array.isArray below
							const blocks = JSON.parse(value) as PortableTextBlock[];
							if (!Array.isArray(blocks)) continue;

							const rewriteResult = rewritePortableTextUrls(blocks, urlMap, baseMap);

							if (rewriteResult.changed) {
								updates[field.slug] = JSON.stringify(blocks);
								rowUpdated = true;
								rowUrlsRewritten += rewriteResult.urlsRewritten;
							}
						} catch {
							// Not valid JSON, try string replacement as fallback
							const stringResult = rewriteStringUrls(value, urlMap, baseMap);
							if (stringResult.changed) {
								updates[field.slug] = stringResult.newValue;
								rowUpdated = true;
								rowUrlsRewritten += stringResult.urlsRewritten;
							}
						}
					}

					// Handle string/text fields - simple string replacement
					for (const field of stringFields) {
						const value = row[field.slug];
						if (!value || typeof value !== "string") continue;

						const stringResult = rewriteStringUrls(value, urlMap, baseMap);
						if (stringResult.changed) {
							updates[field.slug] = stringResult.newValue;
							rowUpdated = true;
							rowUrlsRewritten += stringResult.urlsRewritten;
						}
					}

					// Handle image/file fields - normalize to MediaValue objects
					for (const field of mediaFields) {
						const value = row[field.slug];
						if (!value || typeof value !== "string") continue;

						// Values are stored as JSON MediaValue objects (e.g. featured_image from
						// import normalizes to {"provider":"external","src":"<wp url>"}). Match on the
						// inner `src`, falling back to the raw value for legacy bare-URL rows.
						const current = extractMediaUrl(value);
						const newUrl = findMatchingUrl(current, urlMap, baseMap);
						if (newUrl) {
							// Normalize into a proper MediaValue instead of storing a bare URL
							try {
								const normalized = await normalizeMediaValue(newUrl, getProvider);
								updates[field.slug] = normalized ? JSON.stringify(normalized) : newUrl;
							} catch {
								updates[field.slug] = newUrl;
							}
							rowUpdated = true;
							rowUrlsRewritten++;
						} else if (isUnresolvedInternalMedia(value)) {
							const normalized = await normalizeMediaValue(current, getProvider).catch(() => null);
							if (normalized?.provider === "local") {
								updates[field.slug] = JSON.stringify(normalized);
								rowUpdated = true;
								rowUrlsRewritten++;
							}
						}
					}

					if (rowUpdated) {
						try {
							// Build update query dynamically
							// eslint-disable-next-line typescript/no-unsafe-type-assertion -- Kysely dynamic table requires type assertion
							let query = db.updateTable(tableName as any).where("id", "=", row.id);

							for (const [key, value] of Object.entries(updates)) {
								// eslint-disable-next-line typescript/no-unsafe-type-assertion -- Kysely dynamic column update requires type assertion
								query = query.set({ [key]: value } as any);
							}

							await query.execute();

							result.updated++;
							result.urlsRewritten += rowUrlsRewritten;
							result.byCollection[collection.slug] =
								(result.byCollection[collection.slug] || 0) + 1;
							await markCollectionStale(collection.slug);
						} catch (updateError) {
							result.errors.push({
								collection: collection.slug,
								id: row.id,
								error: updateError instanceof Error ? updateError.message : "Update failed",
							});
						}
					}
				}
			} catch (queryError) {
				result.errors.push({
					collection: collection.slug,
					id: "*",
					error: queryError instanceof Error ? queryError.message : "Query failed for collection",
				});
			}
			if (result.nextCursor) break;
		}
	} finally {
		for (const collectionSlug of staleMarkFailedCollections) {
			if (staleMarkedCollections.has(collectionSlug)) continue;
			const marked = await markUsageCollectionStale(db, collectionSlug, "CONTENT_USAGE_STALE");
			if (marked) staleMarkedCollections.add(collectionSlug);
		}
	}

	return result;
}
