import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { rewriteUrls } from "../../../src/astro/routes/api/import/wordpress/rewrite-urls.js";
import { ContentRepository } from "../../../src/database/repositories/content.js";
import type { Database } from "../../../src/database/types.js";
import { setupTestDatabaseWithCollections, teardownTestDatabase } from "../../utils/test-db.js";

const OLD = "https://wp.example.com/wp-content/uploads/hero.jpg";
const NEW = "/_emdash/api/media/file/hero.jpg";

describe("WordPress URL rewrite in batches", () => {
	let db: Kysely<Database>;

	beforeEach(async () => {
		db = await setupTestDatabaseWithCollections();
		const repo = new ContentRepository(db);
		for (const type of ["post", "page"]) {
			for (let i = 0; i < 3; i++) {
				await repo.create({ type, slug: `${type}-${i}`, data: { title: `<img src="${OLD}">` } });
			}
		}
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	async function titles(): Promise<string[]> {
		const rows = [];
		for (const table of ["ec_post", "ec_page"]) {
			// eslint-disable-next-line typescript/no-explicit-any -- dynamic ec_ table not in the static schema
			rows.push(
				...(await db
					.selectFrom(table as any)
					.select("title")
					.execute()),
			);
		}
		return rows.map((row) => String(row.title));
	}

	it("walks every row across calls without visiting more than the limit per call", async () => {
		const updatedPerCall: number[] = [];
		let cursor: string | null = null;
		for (let call = 0; call < 10; call++) {
			const result = await rewriteUrls(db, { [OLD]: NEW }, () => undefined, undefined, undefined, {
				cursor,
				limit: 2,
			});
			updatedPerCall.push(result.updated);
			if (result.done) break;
			expect(result.nextCursor).toBeTruthy();
			cursor = result.nextCursor!;
		}

		expect(Math.max(...updatedPerCall)).toBeLessThanOrEqual(2);
		expect(updatedPerCall.reduce((a, b) => a + b, 0)).toBe(6);
		expect(await titles()).toEqual(Array(6).fill(`<img src="${NEW}">`));
	});

	it("rewrites everything in one call when no batch is requested", async () => {
		const result = await rewriteUrls(db, { [OLD]: NEW }, () => undefined);

		expect(result).toMatchObject({ updated: 6, done: true });
		expect(result.nextCursor).toBeUndefined();
	});
});
