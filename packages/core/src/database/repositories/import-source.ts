import type { Kysely } from "kysely";
import { ulid } from "ulidx";

import type { Database } from "../types.js";

export type ImportSourceKind =
	| "post"
	| "term"
	| "byline"
	| "media"
	| "menu"
	| "menu_item"
	| "comment";

export const IMPORT_SOURCE_KINDS = [
	"post",
	"term",
	"byline",
	"media",
	"menu",
	"menu_item",
	"comment",
] as const satisfies readonly ImportSourceKind[];

export interface ImportSourceRow {
	id: string;
	kind: ImportSourceKind;
	sourceId: string;
	targetId: string;
	collection: string | null;
	sourceUrl: string | null;
	completedAt: string | null;
	preexisting: boolean;
	pending: boolean;
	createdAt: string;
	/** When the import last wrote the CMS item; later edits come from someone else. */
	writtenAt: string | null;
}

export interface ImportSourceRecord {
	sourceId: string;
	targetId: string;
	/** Collection the item was imported into; null on rows written before it was recorded. */
	collection: string | null;
	sourceUrl: string | null;
	completed: boolean;
	/** The CMS already had this item before the import; later runs leave it alone. */
	preexisting: boolean;
	/** Registered before its CMS item was created; a later run creates or confirms it. */
	pending: boolean;
}

const RECORD_COLUMNS = [
	"source_id",
	"target_id",
	"collection",
	"source_url",
	"completed_at",
	"preexisting",
	"pending",
] as const;

const TRAILING_SLASHES = /\/+$/;

/** Canonical form of a source site's base URL, used as the registry key. */
export function normalizeImportSource(url: string): string {
	const parsed = new URL(url);
	const path = parsed.pathname.replace(TRAILING_SLASHES, "");
	return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}`;
}

/**
 * After the CMS publishes a post on the schedule the import gave it, move the
 * import's write time along for every source whose last write is still the
 * newest change, so the publication doesn't read as an edit in the CMS.
 */
export async function followScheduledPublish(
	db: Kysely<Database>,
	collection: string,
	targetId: string,
	before: string,
	publishedAt: string,
): Promise<void> {
	const rows = await db
		.selectFrom("_emdash_import_sources")
		.select(["id", "written_at"])
		.where("kind", "=", "post")
		.where("collection", "=", collection)
		.where("target_id", "=", targetId)
		.execute();
	const ids = rows
		.filter((row) => row.written_at && Date.parse(row.written_at) >= Date.parse(before))
		.map((row) => row.id);
	if (ids.length === 0) return;
	await db
		.updateTable("_emdash_import_sources")
		.set({ written_at: publishedAt })
		.where("id", "in", ids)
		.execute();
}

/**
 * Remembers which CMS item each imported source item became, so an import
 * can run again without creating duplicates or touching finished items.
 */
export class ImportSourceRepository {
	readonly source: string;

	constructor(
		private db: Kysely<Database>,
		sourceUrl: string,
	) {
		this.source = normalizeImportSource(sourceUrl);
	}

	async get(kind: ImportSourceKind, sourceId: string): Promise<ImportSourceRecord | undefined> {
		const row = await this.db
			.selectFrom("_emdash_import_sources")
			.select(RECORD_COLUMNS)
			.where("source", "=", this.source)
			.where("kind", "=", kind)
			.where("source_id", "=", sourceId)
			.executeTakeFirst();
		return row ? toRecord(row) : undefined;
	}

	async list(kind: ImportSourceKind): Promise<Map<string, ImportSourceRecord>> {
		const rows = await this.db
			.selectFrom("_emdash_import_sources")
			.select(RECORD_COLUMNS)
			.where("source", "=", this.source)
			.where("kind", "=", kind)
			.execute();
		return new Map(rows.map((row) => [row.source_id, toRecord(row)]));
	}

	async register(
		kind: ImportSourceKind,
		sourceId: string,
		targetId: string,
		options: {
			sourceUrl?: string;
			collection?: string;
			completed?: boolean;
			pending?: boolean;
		} = {},
	): Promise<void> {
		const now = new Date().toISOString();
		const completedAt = options.completed ? now : null;
		const pending = options.pending ? 1 : 0;
		await this.db
			.insertInto("_emdash_import_sources")
			.values({
				id: ulid(),
				source: this.source,
				kind,
				source_id: sourceId,
				target_id: targetId,
				collection: options.collection ?? null,
				source_url: options.sourceUrl ?? null,
				completed_at: completedAt,
				pending,
				created_at: now,
			})
			.onConflict((oc) =>
				oc.columns(["source", "kind", "source_id"]).doUpdateSet({
					target_id: targetId,
					collection: options.collection ?? null,
					source_url: options.sourceUrl ?? null,
					completed_at: completedAt,
					pending,
					created_at: now,
				}),
			)
			.execute();
	}

	/**
	 * Register a pending row for an item unless one exists, and return the row
	 * that ends up there: two runs claiming the same item get the same target.
	 */
	async claim(
		kind: ImportSourceKind,
		sourceId: string,
		targetId: string,
		options: { sourceUrl?: string; collection?: string } = {},
	): Promise<ImportSourceRecord> {
		await this.db
			.insertInto("_emdash_import_sources")
			.values({
				id: ulid(),
				source: this.source,
				kind,
				source_id: sourceId,
				target_id: targetId,
				collection: options.collection ?? null,
				source_url: options.sourceUrl ?? null,
				completed_at: null,
				pending: 1,
				created_at: new Date().toISOString(),
			})
			.onConflict((oc) => oc.columns(["source", "kind", "source_id"]).doNothing())
			.execute();
		const record = await this.get(kind, sourceId);
		if (!record) throw new Error(`Import source row for ${kind} ${sourceId} was not written`);
		return record;
	}

	/**
	 * Finish a pending row that still points at `claimedId`, pointing it at
	 * `targetId`. Returns false when another run already finished the row.
	 */
	async settle(
		kind: ImportSourceKind,
		sourceId: string,
		claimedId: string,
		targetId: string,
	): Promise<boolean> {
		const result = await this.db
			.updateTable("_emdash_import_sources")
			.set({ target_id: targetId, pending: 0, completed_at: new Date().toISOString() })
			.where("source", "=", this.source)
			.where("kind", "=", kind)
			.where("source_id", "=", sourceId)
			.where("pending", "=", 1)
			.where("target_id", "=", claimedId)
			.executeTakeFirst();
		return Number(result.numUpdatedRows ?? 0) > 0;
	}

	/**
	 * Turn a pending row that still points at `claimedId`, whose item was never
	 * written, into a row for an item the CMS already had. Returns false when
	 * another run already finished the row.
	 */
	async settlePreexisting(
		kind: ImportSourceKind,
		sourceId: string,
		claimedId: string,
		targetId: string,
	): Promise<boolean> {
		const result = await this.db
			.updateTable("_emdash_import_sources")
			.set({
				target_id: targetId,
				pending: 0,
				preexisting: 1,
				completed_at: new Date().toISOString(),
			})
			.where("source", "=", this.source)
			.where("kind", "=", kind)
			.where("source_id", "=", sourceId)
			.where("pending", "=", 1)
			.where("target_id", "=", claimedId)
			.executeTakeFirst();
		return Number(result.numUpdatedRows ?? 0) > 0;
	}

	async findOthersAt(
		kind: ImportSourceKind,
		targetId: string,
		sourceId: string,
	): Promise<ImportSourceRecord[]> {
		const rows = await this.db
			.selectFrom("_emdash_import_sources")
			.select(RECORD_COLUMNS)
			.where("source", "=", this.source)
			.where("kind", "=", kind)
			.where("target_id", "=", targetId)
			.where("source_id", "!=", sourceId)
			.execute();
		return rows.map(toRecord);
	}

	/**
	 * Turn a row that wrongly says the CMS already had the item, still pointing
	 * at `wrongId`, into a pending row for a new item `targetId`. Returns false
	 * when another run already changed the row.
	 */
	async reclaim(
		kind: ImportSourceKind,
		sourceId: string,
		wrongId: string,
		targetId: string,
		options: { collection?: string } = {},
	): Promise<boolean> {
		const result = await this.db
			.updateTable("_emdash_import_sources")
			.set({
				target_id: targetId,
				collection: options.collection ?? null,
				preexisting: 0,
				pending: 1,
				completed_at: null,
				created_at: new Date().toISOString(),
			})
			.where("source", "=", this.source)
			.where("kind", "=", kind)
			.where("source_id", "=", sourceId)
			.where("preexisting", "=", 1)
			.where("target_id", "=", wrongId)
			.executeTakeFirst();
		return Number(result.numUpdatedRows ?? 0) > 0;
	}

	/**
	 * Record that the CMS already had this item, so later runs leave it alone.
	 * A row an import already wrote for the item is kept as it is.
	 */
	async registerPreexisting(
		kind: ImportSourceKind,
		sourceId: string,
		targetId: string,
		options: { collection?: string } = {},
	): Promise<void> {
		const now = new Date().toISOString();
		await this.db
			.insertInto("_emdash_import_sources")
			.values({
				id: ulid(),
				source: this.source,
				kind,
				source_id: sourceId,
				target_id: targetId,
				collection: options.collection ?? null,
				source_url: null,
				completed_at: now,
				preexisting: 1,
				created_at: now,
			})
			.onConflict((oc) => oc.columns(["source", "kind", "source_id"]).doNothing())
			.execute();
	}

	/** Record that the CMS item of a pending row now exists. */
	async confirm(
		kind: ImportSourceKind,
		sourceId: string,
		options: { completed?: boolean } = {},
	): Promise<void> {
		await this.db
			.updateTable("_emdash_import_sources")
			.set(
				options.completed ? { pending: 0, completed_at: new Date().toISOString() } : { pending: 0 },
			)
			.where("source", "=", this.source)
			.where("kind", "=", kind)
			.where("source_id", "=", sourceId)
			.execute();
	}

	async markWritten(kind: ImportSourceKind, sourceId: string): Promise<void> {
		await this.db
			.updateTable("_emdash_import_sources")
			.set({ written_at: new Date().toISOString() })
			.where("source", "=", this.source)
			.where("kind", "=", kind)
			.where("source_id", "=", sourceId)
			.execute();
	}

	async markCompleted(kind: ImportSourceKind, sourceId: string): Promise<void> {
		await this.db
			.updateTable("_emdash_import_sources")
			.set({ completed_at: new Date().toISOString() })
			.where("source", "=", this.source)
			.where("kind", "=", kind)
			.where("source_id", "=", sourceId)
			.execute();
	}

	/** One page of registry rows in id order, starting after `afterId`. */
	async page(options: {
		kind?: ImportSourceKind;
		afterId?: string;
		limit: number;
	}): Promise<{ rows: ImportSourceRow[]; hasMore: boolean }> {
		let query = this.db
			.selectFrom("_emdash_import_sources")
			.select([
				"id",
				"kind",
				"source_id",
				"target_id",
				"collection",
				"source_url",
				"completed_at",
				"preexisting",
				"pending",
				"created_at",
				"written_at",
			])
			.where("source", "=", this.source);
		if (options.kind) query = query.where("kind", "=", options.kind);
		if (options.afterId) query = query.where("id", ">", options.afterId);
		const rows = await query
			.orderBy("id")
			.limit(options.limit + 1)
			.execute();
		return {
			hasMore: rows.length > options.limit,
			rows: rows.slice(0, options.limit).map((row) => ({
				id: row.id,
				// eslint-disable-next-line typescript/no-unsafe-type-assertion -- written only through register()
				kind: row.kind as ImportSourceKind,
				sourceId: row.source_id,
				targetId: row.target_id,
				collection: row.collection,
				sourceUrl: row.source_url,
				completedAt: row.completed_at,
				preexisting: row.preexisting !== 0,
				pending: row.pending !== 0,
				createdAt: row.created_at,
				writtenAt: row.written_at,
			})),
		};
	}
}

function toRecord(row: {
	source_id: string;
	target_id: string;
	collection: string | null;
	source_url: string | null;
	completed_at: string | null;
	preexisting: number;
	pending: number;
}): ImportSourceRecord {
	return {
		sourceId: row.source_id,
		targetId: row.target_id,
		collection: row.collection,
		sourceUrl: row.source_url,
		completed: row.completed_at !== null,
		preexisting: row.preexisting !== 0,
		pending: row.pending !== 0,
	};
}
