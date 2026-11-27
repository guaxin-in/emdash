import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	handleContentCreate,
	handleContentSchedule,
	handleContentUpdate,
} from "../../../src/api/handlers/content.js";
import {
	importContent,
	type WpPluginImportConfig,
} from "../../../src/astro/routes/api/import/wordpress-plugin/execute.js";
import type { EmDashHandlers, EmDashManifest } from "../../../src/astro/types.js";
import { ImportSourceRepository } from "../../../src/database/repositories/import-source.js";
import type { Database } from "../../../src/database/types.js";
import type { NormalizedItem } from "../../../src/import/types.js";
import { publishDueContent } from "../../../src/scheduled-publish.js";
import { setupTestDatabaseWithCollections, teardownTestDatabase } from "../../utils/test-db.js";

const SOURCE = "https://wp.example.com";

function makeItem(overrides: Partial<NormalizedItem>): NormalizedItem {
	return {
		sourceId: 1,
		postType: "post",
		status: "publish",
		slug: "item",
		title: "Item",
		content: [],
		date: new Date("2026-01-01T00:00:00Z"),
		...overrides,
	};
}

const config: WpPluginImportConfig = {
	postTypeMappings: { post: { collection: "post", enabled: true } },
	skipExisting: true,
};

const manifest = { collections: { post: {} } } as unknown as EmDashManifest;

function makeEmdash(db: Kysely<Database>): EmDashHandlers {
	return {
		db,
		handleContentCreate: (collection: string, body: { data: Record<string, unknown> }) =>
			handleContentCreate(db, collection, body),
		handleContentSchedule: (collection: string, id: string, scheduledAt: string) =>
			handleContentSchedule(db, collection, id, scheduledAt),
	} as unknown as EmDashHandlers;
}

async function updatedAt(db: Kysely<Database>, id: string): Promise<string> {
	const row = await db
		// eslint-disable-next-line typescript/no-explicit-any -- dynamic ec_ table not in the static schema
		.selectFrom("ec_post" as any)
		.select("updated_at")
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	return (row as { updated_at: string }).updated_at;
}

describe("WordPress import write time", () => {
	let db: Kysely<Database>;
	let registry: ImportSourceRepository;

	beforeEach(async () => {
		db = await setupTestDatabaseWithCollections();
		registry = new ImportSourceRepository(db, SOURCE);
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	it("records when the import last wrote each post, scheduling included", async () => {
		const future = new Date(Date.now() + 86_400_000);
		await importContent(
			[
				makeItem({ sourceId: 1, slug: "published" }),
				makeItem({ sourceId: 2, slug: "scheduled", status: "future", date: future }),
			],
			config,
			makeEmdash(db),
			manifest,
			undefined,
			undefined,
			registry,
		);

		const { rows } = await registry.page({ kind: "post", limit: 10 });
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.writtenAt).not.toBeNull();
			expect(Date.parse(row.writtenAt!)).toBeGreaterThanOrEqual(
				Date.parse(await updatedAt(db, row.targetId)),
			);
		}
	});

	it("keeps a scheduled post as the import left it when the CMS publishes it", async () => {
		const future = new Date(Date.now() + 86_400_000);
		await importContent(
			[
				makeItem({ sourceId: 1, slug: "untouched", status: "future", date: future }),
				makeItem({ sourceId: 2, slug: "edited", status: "future", date: future }),
			],
			config,
			makeEmdash(db),
			manifest,
			undefined,
			undefined,
			registry,
		);
		const edited = await registry.get("post", "2");
		await new Promise((resolve) => setTimeout(resolve, 5));
		await handleContentUpdate(db, "post", edited!.targetId, { data: { title: "Changed" } });

		await publishDueContent(db, { currentTime: new Date(future.getTime() + 60_000) });

		const { rows } = await registry.page({ kind: "post", limit: 10 });
		const after = new Map(
			await Promise.all(
				rows.map(async (row) => [
					row.sourceId,
					Date.parse(row.writtenAt!) >= Date.parse(await updatedAt(db, row.targetId)),
				]),
			),
		);
		expect(Object.fromEntries(after)).toEqual({ "1": true, "2": false });
	});

	it("leaves the write time empty for a post the CMS already had", async () => {
		await handleContentCreate(db, "post", { data: { title: "Mine" }, slug: "mine" });
		await importContent(
			[makeItem({ sourceId: 1, slug: "mine" })],
			config,
			makeEmdash(db),
			manifest,
			undefined,
			undefined,
			registry,
		);

		const { rows } = await registry.page({ kind: "post", limit: 10 });
		expect(rows.map((row) => [row.preexisting, row.writtenAt])).toEqual([[true, null]]);
	});
});
