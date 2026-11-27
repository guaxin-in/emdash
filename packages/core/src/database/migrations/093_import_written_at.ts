import type { Kysely } from "kysely";

import { columnExists } from "../dialect-helpers.js";

export async function up(db: Kysely<unknown>): Promise<void> {
	if (!(await columnExists(db, "_emdash_import_sources", "written_at"))) {
		await db.schema.alterTable("_emdash_import_sources").addColumn("written_at", "text").execute();
	}
}

export async function down(db: Kysely<unknown>): Promise<void> {
	if (await columnExists(db, "_emdash_import_sources", "written_at")) {
		await db.schema.alterTable("_emdash_import_sources").dropColumn("written_at").execute();
	}
}
