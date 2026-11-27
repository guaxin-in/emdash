import { sql, type Kysely } from "kysely";

import {
	ImportSourceRepository,
	type ImportSourceKind,
	type ImportSourceRow,
} from "../../database/repositories/import-source.js";
import {
	decodeCursor,
	encodeCursor,
	InvalidCursorError,
} from "../../database/repositories/types.js";
import type { Database } from "../../database/types.js";
import { validateIdentifier } from "../../database/validate.js";
import { chunks, SQL_BATCH_SIZE } from "../../utils/chunks.js";
import { isMissingTableError } from "../../utils/db-errors.js";
import type { ApiResult } from "../types.js";

export type ImportSourceTargetState = "present" | "trashed" | "missing";

export interface ImportSourceItem {
	kind: ImportSourceKind;
	sourceId: string;
	targetId: string;
	collection: string | null;
	sourceUrl: string | null;
	completedAt: string | null;
	createdAt: string;
	writtenAt: string | null;
	preexisting: boolean;
	pending: boolean;
	target: ImportSourceTargetState;
}

const TARGET_TABLES: Record<Exclude<ImportSourceKind, "post">, string> = {
	term: "taxonomies",
	byline: "_emdash_bylines",
	media: "media",
	menu: "_emdash_menus",
	menu_item: "_emdash_menu_items",
	comment: "_emdash_comments",
};

/** Items one source site's import registered, with the state of each CMS target. */
export async function handleImportSourcesList(
	db: Kysely<Database>,
	options: { source: string; kind?: ImportSourceKind; cursor?: string; limit: number },
): Promise<ApiResult<{ items: ImportSourceItem[]; nextCursor?: string }>> {
	try {
		const afterId = options.cursor ? decodeCursor(options.cursor).id : undefined;
		const { rows, hasMore } = await new ImportSourceRepository(db, options.source).page({
			kind: options.kind,
			afterId,
			limit: options.limit,
		});
		const states = await targetStates(db, rows);
		const items = rows.map((row) => ({
			kind: row.kind,
			sourceId: row.sourceId,
			targetId: row.targetId,
			collection: row.collection,
			sourceUrl: row.sourceUrl,
			completedAt: row.completedAt,
			createdAt: row.createdAt,
			writtenAt: row.writtenAt,
			preexisting: row.preexisting,
			pending: row.pending,
			target: states.get(row.id) ?? "missing",
		}));
		const last = rows.at(-1);
		return {
			success: true,
			data: hasMore && last ? { items, nextCursor: encodeCursor(last.id, last.id) } : { items },
		};
	} catch (error) {
		if (error instanceof InvalidCursorError) {
			return { success: false, error: { code: "INVALID_CURSOR", message: "Invalid cursor" } };
		}
		console.error("[import sources] list failed:", error);
		return {
			success: false,
			error: { code: "IMPORT_SOURCES_LIST_ERROR", message: "Failed to list import sources" },
		};
	}
}

/** Registry row id -> target state, with one query per table and batch of ids. */
async function targetStates(
	db: Kysely<Database>,
	rows: ImportSourceRow[],
): Promise<Map<string, ImportSourceTargetState>> {
	const groups = new Map<string, { table: string; content: boolean; rows: ImportSourceRow[] }>();
	for (const row of rows) {
		let table: string;
		if (row.kind === "post") {
			if (!row.collection) continue;
			validateIdentifier(row.collection, "collection slug");
			table = `ec_${row.collection}`;
		} else {
			table = TARGET_TABLES[row.kind];
		}
		let group = groups.get(table);
		if (!group) {
			group = { table, content: row.kind === "post", rows: [] };
			groups.set(table, group);
		}
		group.rows.push(row);
	}

	const states = new Map<string, ImportSourceTargetState>();
	for (const group of groups.values()) {
		const found = new Map<string, ImportSourceTargetState>();
		const targetIds = [...new Set(group.rows.map((row) => row.targetId))];
		for (const batch of chunks(targetIds, SQL_BATCH_SIZE)) {
			try {
				const result = group.content
					? await sql<{ id: string; deleted_at: string | null }>`
							SELECT id, deleted_at FROM ${sql.ref(group.table)} WHERE id IN (${sql.join(batch)})
						`.execute(db)
					: await sql<{ id: string; deleted_at: null }>`
							SELECT id, NULL AS deleted_at FROM ${sql.ref(group.table)} WHERE id IN (${sql.join(batch)})
						`.execute(db);
				for (const target of result.rows) {
					found.set(target.id, target.deleted_at ? "trashed" : "present");
				}
			} catch (error) {
				if (!isMissingTableError(error)) throw error;
			}
		}
		for (const row of group.rows) {
			states.set(row.id, found.get(row.targetId) ?? "missing");
		}
	}
	return states;
}
