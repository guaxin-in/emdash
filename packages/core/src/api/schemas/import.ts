import { z } from "zod";

import { httpUrl } from "./common.js";
import { CONTENT_TYPE_RE } from "./media.js";

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export const importProbeBody = z.object({
	url: httpUrl,
});

export const wpPluginAnalyzeBody = z.object({
	url: httpUrl,
	token: z.string().min(1),
});

export const wpPluginExecuteBody = z.object({
	url: httpUrl,
	token: z.string().min(1),
	config: z.record(z.string(), z.unknown()),
	// --- Chunked mode (issue #475). Absent phase = single-shot legacy run. ---
	// The admin drives the import in a loop of bounded requests; cross-chunk
	// state travels with the client so the server stays stateless.
	phase: z.enum(["content", "comments", "finalize"]).optional(),
	/** Position within the phase: post-type index + WP page (content), page (comments) */
	cursor: z
		.object({
			postTypeIndex: z.number().int().min(0).default(0),
			page: z.number().int().min(1).default(1),
		})
		.optional(),
	/** WP post ID -> created EmDash item, accumulated across content chunks */
	idMap: z
		.record(z.string(), z.object({ id: z.string().min(1), collection: z.string().min(1) }))
		.optional(),
	/** Source translation group -> EmDash item ID, accumulated across content chunks */
	translationGroups: z.record(z.string(), z.string().min(1)).optional(),
	/** WP comment ID -> EmDash root comment ID, accumulated across comment chunks */
	commentRoots: z.record(z.string(), z.string().min(1)).optional(),
	/** Another content page may be importing at the same time: leave translated posts out */
	parallel: z.boolean().optional(),
});

export const wxrImportConfig = z.object({
	postTypeMappings: z.record(
		z.string(),
		z.object({
			collection: z.string().min(1),
			enabled: z.boolean(),
		}),
	),
	skipExisting: z.boolean().default(false),
	importSections: z.boolean().optional(),
	authorMappings: z.record(z.string(), z.string().min(1).nullable()).optional(),
	locale: z.string().min(1).optional(),
});

export const wxrChunkCursor = z.object({
	offset: z.number().int().min(0).max(10_000_000),
	source: z.string().regex(/^[a-f0-9]{64}$/),
	taxonomiesReady: z.literal(true),
});

export const wxrChunkState = z.object({
	translationGroups: z
		.record(z.string().max(1024), z.string().min(1).max(256))
		.refine((groups) => Object.keys(groups).length <= 100_000, "Too many translation groups"),
});

const wpPrepareField = z.object({
	slug: z.string().min(1),
	label: z.string().min(1),
	type: z.string().min(1),
	required: z.boolean(),
	searchable: z.boolean().optional(),
});

export const wpPrepareBody = z.object({
	postTypes: z.array(
		z
			.object({
				name: z.string().min(1),
				collection: z.string().min(1).optional(),
				suggestedCollection: z.string().min(1).optional(),
				fields: z.array(wpPrepareField).optional(),
				requiredFields: z.array(wpPrepareField).optional(),
			})
			.refine((pt) => pt.collection || pt.suggestedCollection, {
				message: "collection or suggestedCollection is required",
				path: ["collection"],
			})
			.transform((pt) => ({
				name: pt.name,
				collection: pt.collection ?? pt.suggestedCollection!,
				fields: pt.fields ?? pt.requiredFields ?? [],
			})),
	),
});

export const wpMediaImportBody = z.object({
	attachments: z.array(z.record(z.string(), z.unknown())),
	stream: z.boolean().optional(),
	/** Base URL of the source site; attachments imported from it before are not downloaded again */
	source: httpUrl.optional(),
});

export const wpMediaFileFields = z.object({
	/** Base URL of the source site */
	source: httpUrl,
	/** Attachment id, or `path:` and the path under uploads */
	key: z.string().min(1).max(2048),
	url: httpUrl,
	filename: z.string().min(1).max(255),
	type: z.string().max(255).regex(CONTENT_TYPE_RE),
});

export const importSourcesQuery = z.object({
	source: httpUrl,
	kind: z.enum(["post", "term", "byline", "media", "menu", "menu_item", "comment"]).optional(),
	cursor: z.string().min(1).optional(),
	limit: z.coerce.number().int().min(1).max(500).default(200),
});

export const wpRewriteUrlsBody = z.object({
	urlMap: z.record(z.string(), z.string()),
	collections: z.array(z.string()).optional(),
	/** Present (`null` to start) to rewrite in batches; continue with the returned `nextCursor` */
	cursor: z.string().nullable().optional(),
	/** Rows visited per batch */
	limit: z.number().int().min(1).max(500).optional(),
});

export const wpReplaceBody = z.object({
	preview: z.boolean().optional(),
});
