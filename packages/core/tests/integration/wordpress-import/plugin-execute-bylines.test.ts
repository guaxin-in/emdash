import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleContentCreate } from "../../../src/api/handlers/content.js";
import {
	importContent,
	type WpPluginImportConfig,
} from "../../../src/astro/routes/api/import/wordpress-plugin/execute.js";
import type { EmDashHandlers, EmDashManifest } from "../../../src/astro/types.js";
import { ImportSourceRepository } from "../../../src/database/repositories/import-source.js";
import type { Database } from "../../../src/database/types.js";
import type { NormalizedItem } from "../../../src/import/types.js";
import { bylineIdentity } from "../../../src/import/utils.js";
import { setupTestDatabaseWithCollections, teardownTestDatabase } from "../../utils/test-db.js";

const config: WpPluginImportConfig = {
	postTypeMappings: { post: { collection: "post", enabled: true } },
	skipExisting: true,
};

const manifest = { collections: { post: {} } } as unknown as EmDashManifest;

function item(sourceId: number, author: Partial<NormalizedItem>): NormalizedItem {
	return {
		sourceId,
		postType: "post",
		status: "publish",
		slug: `post-${sourceId}`,
		title: "Post",
		content: [],
		date: new Date("2026-01-01T00:00:00Z"),
		...author,
	};
}

describe("WordPress import bylines", () => {
	let db: Kysely<Database>;

	beforeEach(async () => {
		db = await setupTestDatabaseWithCollections();
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	it("takes the public slug and name of each author, never an email", async () => {
		const emdash = {
			db,
			handleContentCreate: (collection: string, body: { data: Record<string, unknown> }) =>
				handleContentCreate(db, collection, body),
		} as unknown as EmDashHandlers;

		await importContent(
			[
				item(1, {
					author: "sarah.rodrigues@example.com",
					authorName: "Sarah Rodrigues",
					authorSlug: "sarah-rodrigues",
				}),
				item(2, {
					author: "marlete@example.com",
					authorName: "Marlete",
					authorSlug: "marleteexample-com",
				}),
				item(3, { author: "bob" }),
			],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			new ImportSourceRepository(db, "https://wp.example.com/"),
		);

		const bylines = await db
			.selectFrom("_emdash_bylines")
			.select(["slug", "display_name"])
			.orderBy("slug")
			.execute();

		expect(bylines.map((byline) => [byline.slug, byline.display_name])).toEqual([
			["bob", "bob"],
			["marlete", "Marlete"],
			["sarah-rodrigues", "Sarah Rodrigues"],
		]);
	});
});

describe("bylineIdentity", () => {
	it("refuses the slug WordPress derives from an email login, even cut at 50 characters", () => {
		const login = "a.very.long.mailbox.name.for.someone@a-long-domain-name.example.com";

		expect(
			bylineIdentity({
				login,
				name: "Someone",
				slug: "a-very-long-mailbox-name-for-someonea-long-domain",
			}),
		).toEqual({ slug: "someone", displayName: "Someone" });
	});

	it("falls back to author when the login and the name are both emails", () => {
		expect(
			bylineIdentity({ login: "x@example.com", name: "x@example.com", slug: "xexample-com" }),
		).toEqual({ slug: "author", displayName: "author" });
	});

	it("keeps a slug the author chose for an email login", () => {
		expect(bylineIdentity({ login: "sarah@example.com", name: "", slug: "sarah" })).toEqual({
			slug: "sarah",
			displayName: "sarah",
		});
	});

	it("shows a login that isn't an email when WordPress has no name", () => {
		expect(bylineIdentity({ login: "JohnDoe", name: "", slug: "john" })).toEqual({
			slug: "john",
			displayName: "JohnDoe",
		});
	});
});
