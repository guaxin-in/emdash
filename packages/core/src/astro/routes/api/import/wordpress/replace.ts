/**
 * WordPress import replace endpoint
 *
 * POST /_emdash/api/import/wordpress/replace
 *
 * Empties the site's content so the import can start over. `{ preview: true }`
 * reports what the site holds and whether emptying is refused; `{}` takes one
 * step and reports whether the site is empty.
 */

import type { APIRoute } from "astro";

import { requirePerm } from "#api/authorize.js";
import { apiError, apiSuccess, handleError } from "#api/error.js";
import { isParseError, parseBody } from "#api/parse.js";
import { wpReplaceBody } from "#api/schemas.js";
import { previewReplace, ReplaceRefusedError, replaceStep } from "#import/replace.js";

export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
	const { emdash, user } = locals;

	const denied = requirePerm(user, "import:execute");
	if (denied) return denied;

	if (!emdash?.db) return apiError("NOT_CONFIGURED", "EmDash is not initialized", 500);
	if (!emdash.storage) {
		return apiError(
			"NO_STORAGE",
			"Storage not configured. Replacing content requires storage.",
			501,
		);
	}

	const body = await parseBody(request, wpReplaceBody);
	if (isParseError(body)) return body;

	try {
		if (body.preview) return apiSuccess(await previewReplace(emdash.db));
		return apiSuccess(await replaceStep(emdash.db, emdash.storage));
	} catch (error) {
		if (error instanceof ReplaceRefusedError) {
			return apiError(error.refusal.code, error.refusal.message, 409);
		}
		return handleError(error, "Failed to replace content", "REPLACE_ERROR");
	}
};
