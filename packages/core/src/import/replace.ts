/**
 * Empty a site's content so an import can start over.
 *
 * Emptying leaves the site as empty as a transfer import requires
 * (`inspectPortableDomain().empty`): every entry of every collection, trash
 * included, with its revisions, SEO, terms and their assignments, bylines,
 * comments, menus, media and their usage index, redirects, user sections and
 * the import registry; the site logo, favicon, default SEO image and theme
 * section previews lose the media they pointed to. Users, sign-in, options, collections and fields,
 * taxonomy definitions, widgets, theme sections, block types, plugins, cron and
 * transfer history stay.
 *
 * A launched site is refused, and so is a site import a worker holds a live
 * lease on; one that waits or failed after it started writing is cancelled and
 * abandoned first. Each call removes one page of media, objects
 * first tracked for cleanup so a failed storage delete is retried by the
 * cleanup sweep; once no media is left, the remaining tables go in one call.
 */

import { sql, type Kysely } from "kysely";

import { handleRedirectDeleteAll } from "../api/handlers/redirects.js";
import { invalidateBylineCache } from "../bylines/index.js";
import { MediaRepository } from "../database/repositories/media.js";
import { OptionsRepository } from "../database/repositories/options.js";
import type { Database } from "../database/types.js";
import { validateIdentifier } from "../database/validate.js";
import { removeUploadAttempt } from "../media/upload-attempts.js";
import {
	invalidateBylineObjectCache,
	invalidateCollectionCache,
	invalidateCommentObjectCache,
	invalidateMenuObjectCache,
	invalidateTaxonomyObjectCache,
} from "../object-cache/index.js";
import { setSiteSettings } from "../settings/index.js";
import type { Storage } from "../storage/types.js";
import { invalidateTermCache } from "../taxonomies/index.js";
import { rowsPerInsert } from "../transfer/format/limits.js";
import { TransferOperationRepository } from "../transfer/ops/operations.js";
import { EXECUTING_IMPORT_STATES, PRE_EXECUTION_IMPORT_STATES } from "../transfer/ops/states.js";
import { timestampIsLive } from "../transfer/ops/time.js";
import { chunks, SQL_BATCH_SIZE } from "../utils/chunks.js";
import { importWriteRunning, REPLACING_OPTION } from "./activity.js";

export { REPLACING_OPTION } from "./activity.js";

/** Set when the site went live; content is never replaced after that. */
export const SITE_LAUNCHED_OPTION = "emdash:site_launched_at";

const MEDIA_PAGE = 100;

const STORAGE_DELETES_AT_ONCE = 10;

/** Content tables emptied after the media, children before the rows they reference. */
export const EMPTIED_TABLES = [
	"_emdash_comment_reactions",
	"_emdash_comments",
	"_emdash_content_references",
	"_emdash_relations",
	"content_taxonomies",
	"_emdash_byline_field_values",
	"_emdash_byline_field_group_values",
	"_emdash_content_bylines",
	"revisions",
	"_emdash_revision_prune_queue",
	"_emdash_seo",
	"_emdash_entry_locks",
	"_emdash_media_usage",
	"_emdash_media_usage_sources",
	"_emdash_media_usage_work",
	"_emdash_media_usage_generation_writes",
] as const;

/** Emptied after the collection rows, which may reference them. */
export const EMPTIED_AFTER_ENTRIES = [
	"taxonomies",
	"_emdash_bylines",
	"_emdash_byline_fields",
	"_emdash_menu_items",
	"_emdash_menus",
	"media_folders",
	"_emdash_import_sources",
] as const;

export interface ReplaceCounts {
	entries: number;
	media: number;
	comments: number;
	terms: number;
	bylines: number;
	menus: number;
	redirects: number;
	importRecords: number;
	/** Sections created in the CMS; the theme's stay. */
	sections: number;
	mediaFolders: number;
	/** Widgets whose content shows an image, which emptying removes. */
	widgetsWithMedia: number;
	/** Entries and media the import registry does not list. */
	notImported: { entries: number; media: number };
}

export type ReplaceRefusal =
	| { code: "SITE_LAUNCHED"; message: string }
	| { code: "IMPORT_RUNNING"; message: string }
	| { code: "TRANSFER_RUNNING"; message: string };

export interface ReplacePreview {
	counts: ReplaceCounts;
	/** Whether the site holds none of the content `counts` lists. */
	empty: boolean;
	replacing: boolean;
	refusal?: ReplaceRefusal;
}

export interface ReplaceStep {
	done: boolean;
	removedMedia: number;
}

export class ReplaceRefusedError extends Error {
	readonly refusal: ReplaceRefusal;

	constructor(refusal: ReplaceRefusal) {
		super(refusal.message);
		this.name = "ReplaceRefusedError";
		this.refusal = refusal;
	}
}

const TRANSFER_RUNNING: ReplaceRefusal = {
	code: "TRANSFER_RUNNING",
	message: "A site import is running; try again once it stops",
};

async function collectionSlugs(db: Kysely<Database>): Promise<string[]> {
	const rows = await db.selectFrom("_emdash_collections").select("slug").execute();
	return rows.map(({ slug }) => {
		validateIdentifier(slug, "collection slug");
		return slug;
	});
}

async function count(
	db: Kysely<Database>,
	table: string,
	where?: ReturnType<typeof sql>,
): Promise<number> {
	const row = await sql<{ n: number | string }>`
		SELECT COUNT(*) AS n FROM ${sql.ref(table)} ${where ? sql`WHERE ${where}` : sql``}
	`.execute(db);
	return Number(row.rows[0]?.n ?? 0);
}

async function countAll(db: Kysely<Database>): Promise<ReplaceCounts> {
	let entries = 0;
	let entriesNotImported = 0;
	for (const slug of await collectionSlugs(db)) {
		const table = `ec_${slug}`;
		const inTable = await count(db, table);
		entries += inTable;
		entriesNotImported +=
			inTable -
			(await count(
				db,
				table,
				sql`id IN (SELECT target_id FROM _emdash_import_sources WHERE kind = 'post')`,
			));
	}
	const media = await count(db, "media");
	return {
		entries,
		media,
		comments: await count(db, "_emdash_comments"),
		terms: await count(db, "taxonomies"),
		bylines: await count(db, "_emdash_bylines"),
		menus: await count(db, "_emdash_menus"),
		redirects: await count(db, "_emdash_redirects"),
		importRecords: await count(db, "_emdash_import_sources"),
		sections: await count(db, "_emdash_sections", sql`source <> 'theme'`),
		mediaFolders: await count(db, "media_folders"),
		widgetsWithMedia: await count(db, "_emdash_widgets", sql`content LIKE ${'%"_type":"image"%'}`),
		notImported: {
			entries: entriesNotImported,
			media:
				media -
				(await count(
					db,
					"media",
					sql`id IN (SELECT target_id FROM _emdash_import_sources WHERE kind = 'media')`,
				)),
		},
	};
}

function launchedRefusal(): ReplaceRefusal {
	return { code: "SITE_LAUNCHED", message: "The site is live, so its content can't be replaced" };
}

async function launched(db: Kysely<Database>): Promise<boolean> {
	return (await new OptionsRepository(db).get(SITE_LAUNCHED_OPTION)) !== null;
}

/** An import or a site import that is writing now. */
async function busyRefusal(db: Kysely<Database>): Promise<ReplaceRefusal | undefined> {
	if (await importWriteRunning(db)) {
		return {
			code: "IMPORT_RUNNING",
			message: "An import is writing to the site; try again once it stops",
		};
	}

	const leased = await db
		.selectFrom("_emdash_transfer_operations")
		.select("id")
		.where("kind", "=", "import")
		.where("state", "in", [...PRE_EXECUTION_IMPORT_STATES, ...EXECUTING_IMPORT_STATES])
		.where("lease_token", "is not", null)
		.where(timestampIsLive(db, "lease_expires_at"))
		.executeTakeFirst();
	return leased ? TRANSFER_RUNNING : undefined;
}

/**
 * Cancel and abandon the site imports that occupy the site, refusing, without
 * changing it, one a worker holds a live lease on.
 */
async function releaseTransfer(db: Kysely<Database>): Promise<void> {
	const operations = new TransferOperationRepository(db);
	for (let operation = await operations.findOccupyingImport(); operation;) {
		let current = operation;
		if (current.state !== "failed" && current.state !== "cancelled") {
			const cancelled = await operations.cancelIfIdle(current.id);
			if (!cancelled) throw new ReplaceRefusedError(TRANSFER_RUNNING);
			current = cancelled;
		}
		if (current.mutationStartedAt !== null) {
			try {
				await operations.abandon(current.id);
			} catch {
				throw new ReplaceRefusedError(TRANSFER_RUNNING);
			}
		}
		const next = await operations.findOccupyingImport();
		if (next?.id === current.id) throw new ReplaceRefusedError(TRANSFER_RUNNING);
		operation = next;
	}
}

export async function previewReplace(db: Kysely<Database>): Promise<ReplacePreview> {
	const counts = await countAll(db);
	const { notImported: _notImported, widgetsWithMedia: _widgetsWithMedia, ...held } = counts;
	const refusal = (await launched(db)) ? launchedRefusal() : await busyRefusal(db);
	return {
		counts,
		empty: Object.values(held).every((value) => value === 0),
		replacing: (await new OptionsRepository(db).get(REPLACING_OPTION)) !== null,
		...(refusal ? { refusal } : {}),
	};
}

async function removeMediaPage(db: Kysely<Database>, storage: Storage): Promise<number> {
	const rows = await db
		.selectFrom("media")
		.select(["id", "storage_key"])
		.orderBy("id")
		.limit(MEDIA_PAGE)
		.execute();
	if (rows.length === 0) return 0;

	const now = new Date().toISOString();
	const byKey = new Map<string, string>();
	for (const { id, storage_key } of rows) {
		if (!byKey.has(storage_key)) byKey.set(storage_key, id);
	}
	for (const page of chunks([...byKey], rowsPerInsert(5))) {
		await db
			.insertInto("_emdash_media_upload_attempts")
			.values(
				page.map(([storage_key, media_id]) => ({
					media_id,
					storage_key,
					status: "cleanup",
					created_at: now,
					updated_at: now,
				})),
			)
			.onConflict((oc) =>
				oc.column("storage_key").doUpdateSet({
					status: (eb) => eb.ref("excluded.status"),
					updated_at: (eb) => eb.ref("excluded.updated_at"),
				}),
			)
			.execute();
	}
	for (const page of chunks(rows, SQL_BATCH_SIZE)) {
		await db
			.deleteFrom("media")
			.where(
				"id",
				"in",
				page.map(({ id }) => id),
			)
			.execute();
	}

	const repo = new MediaRepository(db);
	const keys = [...byKey.keys()];
	for (const batch of chunks(keys, STORAGE_DELETES_AT_ONCE)) {
		await Promise.all(batch.map((key) => removeUploadAttempt(storage, repo, key)));
	}
	return rows.length;
}

async function emptyTables(db: Kysely<Database>): Promise<void> {
	for (const table of EMPTIED_TABLES) {
		await sql`DELETE FROM ${sql.ref(table)}`.execute(db);
	}
	for (const slug of await collectionSlugs(db)) {
		await sql`DELETE FROM ${sql.ref(`ec_${slug}`)}`.execute(db);
		invalidateCollectionCache(slug);
	}
	await db.deleteFrom("_emdash_sections").where("source", "<>", "theme").execute();
	for (const table of EMPTIED_AFTER_ENTRIES) {
		await sql`DELETE FROM ${sql.ref(table)}`.execute(db);
	}

	const redirects = await handleRedirectDeleteAll(db);
	if (!redirects.success) throw new Error(redirects.error.message);

	await setSiteSettings({ logo: null, favicon: null, seo: { defaultOgImage: null } }, db);
	await db
		.updateTable("_emdash_sections")
		.set({ preview_media_id: null })
		.where("preview_media_id", "is not", null)
		.execute();

	invalidateTaxonomyObjectCache();
	invalidateTermCache();
	invalidateBylineObjectCache();
	invalidateBylineCache();
	invalidateMenuObjectCache();
	invalidateCommentObjectCache();
}

/**
 * Take one step of emptying the site: a page of media, or, once no media is
 * left, every other content table. Call until `done`.
 */
export async function replaceStep(db: Kysely<Database>, storage: Storage): Promise<ReplaceStep> {
	if (await launched(db)) throw new ReplaceRefusedError(launchedRefusal());

	const options = new OptionsRepository(db);
	const wasReplacing = (await options.get(REPLACING_OPTION)) !== null;
	await options.set(REPLACING_OPTION, new Date().toISOString());
	try {
		const refusal = await busyRefusal(db);
		if (refusal) throw new ReplaceRefusedError(refusal);
		await releaseTransfer(db);
	} catch (error) {
		if (!wasReplacing) await options.delete(REPLACING_OPTION);
		throw error;
	}

	const removedMedia = await removeMediaPage(db, storage);
	if (removedMedia > 0) return { done: false, removedMedia };

	await emptyTables(db);
	await options.delete(REPLACING_OPTION);
	return { done: true, removedMedia: 0 };
}
