import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { rewriteUrls } from "../../../src/astro/routes/api/import/wordpress/rewrite-urls.js";
import { ContentRepository } from "../../../src/database/repositories/content.js";
import type { Database } from "../../../src/database/types.js";
import type { MediaProvider } from "../../../src/media/types.js";
import { SchemaRegistry } from "../../../src/schema/registry.js";
import { setupTestDatabaseWithCollections, teardownTestDatabase } from "../../utils/test-db.js";

const OLD = "https://wp.example.com/wp-content/uploads/other.jpg";
const NEW = "/_emdash/api/media/file/other.jpg";
const STORED = "/_emdash/api/media/file/01KEY.webp";
const UNRESOLVED = JSON.stringify({ provider: "external", id: "", src: STORED });

function providerWith(keys: string[]): (id: string) => MediaProvider | undefined {
	const local = {
		get: async (key: string) =>
			keys.includes(key)
				? {
						id: "01MEDIA",
						filename: "photo.webp",
						mimeType: "image/webp",
						width: 1200,
						height: 800,
						meta: { storageKey: key },
					}
				: null,
	} as unknown as MediaProvider;
	return (id) => (id === "local" ? local : undefined);
}

describe("WordPress URL rewrite of a media field left unresolved", () => {
	let db: Kysely<Database>;

	beforeEach(async () => {
		db = await setupTestDatabaseWithCollections();
		await new SchemaRegistry(db).createField("post", {
			slug: "featured_image",
			label: "Featured Image",
			type: "image",
		});
		await new ContentRepository(db).create({
			type: "post",
			slug: "post",
			data: { title: "Post", featured_image: UNRESOLVED },
		});
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	async function featured(): Promise<unknown> {
		// eslint-disable-next-line typescript/no-explicit-any -- dynamic ec_ table not in the static schema
		const row = await db
			.selectFrom("ec_post" as any)
			.select("featured_image")
			.executeTakeFirstOrThrow();
		return JSON.parse(String(row.featured_image));
	}

	it("resolves an external value that points at a file of the library", async () => {
		const result = await rewriteUrls(db, { [OLD]: NEW }, providerWith(["01KEY.webp"]));

		expect(result).toMatchObject({ updated: 1, errors: [] });
		expect(await featured()).toMatchObject({
			provider: "local",
			id: "01MEDIA",
			width: 1200,
			height: 800,
		});
	});

	it("leaves the value alone when the library has no such file", async () => {
		const result = await rewriteUrls(db, { [OLD]: NEW }, providerWith([]));

		expect(result).toMatchObject({ updated: 0, errors: [] });
		expect(await featured()).toEqual(JSON.parse(UNRESOLVED));
	});

	it("does not rewrite a resolved value again", async () => {
		await rewriteUrls(db, { [OLD]: NEW }, providerWith(["01KEY.webp"]));

		const again = await rewriteUrls(db, { [OLD]: NEW }, providerWith(["01KEY.webp"]));

		expect(again).toMatchObject({ updated: 0 });
	});
});
