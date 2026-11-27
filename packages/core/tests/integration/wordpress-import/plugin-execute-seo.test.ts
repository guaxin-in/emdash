import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleContentCreate } from "../../../src/api/handlers/content.js";
import {
	importContent,
	type WpPluginImportConfig,
} from "../../../src/astro/routes/api/import/wordpress-plugin/execute.js";
import type { EmDashHandlers, EmDashManifest } from "../../../src/astro/types.js";
import { ImportSourceRepository } from "../../../src/database/repositories/import-source.js";
import { SeoRepository } from "../../../src/database/repositories/seo.js";
import type { Database } from "../../../src/database/types.js";
import type { NormalizedItem } from "../../../src/import/types.js";
import { SchemaRegistry } from "../../../src/schema/registry.js";
import { setupTestDatabaseWithCollections, teardownTestDatabase } from "../../utils/test-db.js";

const config: WpPluginImportConfig = {
	postTypeMappings: { post: { collection: "post", enabled: true } },
	skipExisting: true,
};

const manifest = { collections: { post: {}, page: {} } } as unknown as EmDashManifest;

function item(sourceId: number, overrides: Partial<NormalizedItem> = {}): NormalizedItem {
	return {
		sourceId,
		postType: "post",
		status: "publish",
		slug: `post-${sourceId}`,
		title: `Post ${sourceId}`,
		content: [],
		date: new Date("2026-01-01T00:00:00Z"),
		...overrides,
	};
}

function emdashFor(db: Kysely<Database>): EmDashHandlers {
	return {
		db,
		handleContentCreate: (collection: string, body: Parameters<typeof handleContentCreate>[2]) =>
			handleContentCreate(db, collection, body),
	} as unknown as EmDashHandlers;
}

describe("Yoast SEO into the CMS SEO panel", () => {
	let db: Kysely<Database>;
	let registry: ImportSourceRepository;
	let emdash: EmDashHandlers;

	const run = (items: NormalizedItem[], options: Partial<WpPluginImportConfig> = {}) =>
		importContent(
			items,
			{ ...config, ...options },
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

	const panel = async (sourceId: number) => {
		const row = await registry.get("post", String(sourceId));
		return new SeoRepository(db).get("post", row!.targetId);
	};

	const fields = async () =>
		((await new SchemaRegistry(db).getCollectionWithFields("post"))?.fields ?? [])
			.map((field) => field.slug)
			.filter((slug) => slug.startsWith("seo_"));

	beforeEach(async () => {
		db = await setupTestDatabaseWithCollections();
		registry = new ImportSourceRepository(db, "https://wp.example.com/");
		emdash = emdashFor(db);
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	it("writes the title and description the editor wrote into the SEO panel of a collection with SEO", async () => {
		await new SchemaRegistry(db).updateCollection("post", { hasSeo: true });

		const { result } = await run([
			item(1, {
				seo: { title: "Vacinas do filhote", description: "Quando vacinar" },
				meta: { _yoast: { title: "Vacinas do filhote", description: "Quando vacinar" } },
			}),
			item(2, { seo: {}, meta: { _yoast: { title: "", description: "" } } }),
		]);

		expect(result.errors).toEqual([]);
		expect(await panel(1)).toMatchObject({
			title: "Vacinas do filhote",
			description: "Quando vacinar",
		});
		expect(await panel(2)).toMatchObject({ title: null, description: null });
		expect(await fields()).toEqual([]);
	});

	it("leaves out a value the SEO panel does not accept and keeps the post", async () => {
		await new SchemaRegistry(db).updateCollection("post", { hasSeo: true });

		const { result } = await run([
			item(1, { seo: { title: "t".repeat(201), description: "d".repeat(500) } }),
			item(2, { seo: { title: "Curto", description: "d".repeat(501) } }),
		]);

		expect(result.errors).toEqual([]);
		expect(result.imported).toBe(2);
		expect(await panel(1)).toMatchObject({ title: null, description: "d".repeat(500) });
		expect(await panel(2)).toMatchObject({ title: "Curto", description: null });
	});

	it("writes no SEO when the import leaves SEO out", async () => {
		await new SchemaRegistry(db).updateCollection("post", { hasSeo: true });

		await run([item(1, { seo: { title: "Vacinas" }, meta: { _yoast: { title: "Vacinas" } } })], {
			importSeo: false,
		});

		expect(await panel(1)).toMatchObject({ title: null });
		expect(await fields()).toEqual([]);
	});

	it("keeps the SEO fields of a collection without SEO", async () => {
		const { result } = await run([
			item(1, {
				seo: { title: "Vacinas" },
				meta: { _yoast: { title: "Vacinas", description: "" } },
			}),
		]);

		expect(result.errors).toEqual([]);
		expect(await fields()).toEqual(["seo_title"]);
	});
});
