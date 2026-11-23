import type { Kysely } from "kysely";

import { currentTimestamp } from "../dialect-helpers.js";

/**
 * Where imported items came from, so an import can run again without
 * creating duplicates or overwriting what was edited in the CMS.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await db.schema
		.createTable("_emdash_import_sources")
		.ifNotExists()
		.addColumn("id", "text", (column) => column.primaryKey())
		.addColumn("source", "text", (column) => column.notNull())
		.addColumn("kind", "text", (column) => column.notNull())
		.addColumn("source_id", "text", (column) => column.notNull())
		.addColumn("target_id", "text", (column) => column.notNull())
		.addColumn("collection", "text")
		.addColumn("source_url", "text")
		.addColumn("completed_at", "text")
		.addColumn("preexisting", "integer", (column) => column.notNull().defaultTo(0))
		.addColumn("pending", "integer", (column) => column.notNull().defaultTo(0))
		.addColumn("created_at", "text", (column) => column.notNull().defaultTo(currentTimestamp(db)))
		.execute();

	await db.schema
		.createIndex("idx_emdash_import_sources_source_item")
		.ifNotExists()
		.on("_emdash_import_sources")
		.columns(["source", "kind", "source_id"])
		.unique()
		.execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await db.schema.dropTable("_emdash_import_sources").ifExists().execute();
}
