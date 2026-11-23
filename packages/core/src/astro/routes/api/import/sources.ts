/**
 * Import source registry
 *
 * GET /_emdash/api/import/sources - Items an import registered for one source site
 */

import type { APIRoute } from "astro";

import { requirePerm } from "#api/authorize.js";
import { handleError, requireDb, unwrapResult } from "#api/error.js";
import { handleImportSourcesList } from "#api/handlers/import-sources.js";
import { isParseError, parseQuery } from "#api/parse.js";
import { importSourcesQuery } from "#api/schemas.js";

export const prerender = false;

export const GET: APIRoute = async ({ url, locals }) => {
	const { emdash, user } = locals;

	const dbErr = requireDb(emdash?.db);
	if (dbErr) return dbErr;

	const denied = requirePerm(user, "import:execute");
	if (denied) return denied;

	try {
		const query = parseQuery(url, importSourcesQuery);
		if (isParseError(query)) return query;

		return unwrapResult(await handleImportSourcesList(emdash.db, query));
	} catch (error) {
		return handleError(error, "Failed to list import sources", "IMPORT_SOURCES_LIST_ERROR");
	}
};
