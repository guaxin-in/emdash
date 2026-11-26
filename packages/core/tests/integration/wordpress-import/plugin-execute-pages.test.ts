import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const wp = vi.hoisted(() => ({
	taxonomies: vi.fn(),
	contentPage: vi.fn(),
}));

vi.mock("#import/sources/wordpress-plugin.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../src/import/sources/wordpress-plugin.js")>()),
	fetchPluginTaxonomies: wp.taxonomies,
	fetchPluginContentPage: wp.contentPage,
}));

import { handleContentCreate } from "../../../src/api/handlers/content.js";
import {
	importContent,
	runImportPhase,
	type WpPluginImportConfig,
} from "../../../src/astro/routes/api/import/wordpress-plugin/execute.js";
import type { EmDashHandlers, EmDashManifest } from "../../../src/astro/types.js";
import { ImportSourceRepository } from "../../../src/database/repositories/import-source.js";
import type { Database } from "../../../src/database/types.js";
import type { NormalizedItem } from "../../../src/import/types.js";
import { setupTestDatabaseWithCollections, teardownTestDatabase } from "../../utils/test-db.js";

const SOURCE = "https://wp.example.com";

const config: WpPluginImportConfig = {
	postTypeMappings: { post: { collection: "post", enabled: true } },
	skipExisting: true,
};

const manifest = { collections: { post: {} } } as unknown as EmDashManifest;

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
		handleContentCreate: (collection: string, body: { data: Record<string, unknown> }) =>
			handleContentCreate(db, collection, body),
	} as unknown as EmDashHandlers;
}

async function posts(db: Kysely<Database>) {
	return (
		db
			// eslint-disable-next-line typescript/no-explicit-any -- dynamic ec_ table not in the static schema
			.selectFrom("ec_post" as any)
			.select(["id", "slug", "translation_group"])
			.execute() as Promise<Array<{ id: string; slug: string; translation_group: string }>>
	);
}

async function registered(db: Kysely<Database>) {
	return db
		.selectFrom("_emdash_import_sources")
		.select(["source_id"])
		.where("kind", "=", "post")
		.execute();
}

describe("WordPress content pages imported at the same time", () => {
	let db: Kysely<Database>;
	const body = { url: SOURCE, token: "t", config: {}, phase: "content" as const };

	beforeEach(async () => {
		db = await setupTestDatabaseWithCollections();
		wp.taxonomies.mockReset().mockResolvedValue([]);
		wp.contentPage.mockReset();
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	it("says how many pages the post type has", async () => {
		wp.contentPage.mockResolvedValue({ items: [item(1)], totalPages: 7 });

		const chunk = await runImportPhase(emdashFor(db), body, config, ["post"], manifest);

		expect(chunk.totalPages).toBe(7);
	});

	it("leaves a post with a translation group for a page sent on its own", async () => {
		wp.contentPage.mockResolvedValue({
			items: [item(1), item(2, { translationGroup: "g1", locale: "pt" }), item(3)],
			totalPages: 3,
		});

		const chunk = await runImportPhase(
			emdashFor(db),
			{ ...body, cursor: { postTypeIndex: 0, page: 2 }, parallel: true },
			config,
			["post"],
			manifest,
		);

		expect(chunk.deferred).toBe(1);
		expect(chunk.result.errors).toEqual([]);
		expect((await posts(db)).map((row) => row.slug).toSorted()).toEqual(["post-1", "post-3"]);
		expect((await registered(db)).map((row) => row.source_id).toSorted()).toEqual(["1", "3"]);
	});

	it("imports the deferred post when the page is sent again on its own", async () => {
		const page = {
			items: [item(1), item(2, { translationGroup: "g1", locale: "pt" })],
			totalPages: 3,
		};
		wp.contentPage.mockResolvedValue(page);
		const emdash = emdashFor(db);
		const second = { ...body, cursor: { postTypeIndex: 0, page: 2 } };

		await runImportPhase(emdash, { ...second, parallel: true }, config, ["post"], manifest);
		const again = await runImportPhase(emdash, second, config, ["post"], manifest);

		expect(again.deferred ?? 0).toBe(0);
		expect(again.result.imported).toBe(1);
		expect(again.result.skipped).toBe(1);
		expect(again.chunk?.translationGroups).toHaveProperty("g1");
		expect(await posts(db)).toHaveLength(2);
	});

	it("writes every post once when pages run at the same time", async () => {
		const pages = new Map<number, NormalizedItem[]>();
		for (let page = 1; page <= 4; page++) {
			pages.set(
				page,
				Array.from({ length: 10 }, (_, index) =>
					item((page - 1) * 10 + index + 1, { author: index % 2 ? "alice" : "bob" }),
				),
			);
		}
		wp.contentPage.mockImplementation(async ({ page }: { page: number }) => ({
			items: pages.get(page) ?? [],
			totalPages: 4,
		}));
		const emdash = emdashFor(db);

		await runImportPhase(emdash, body, config, ["post"], manifest);
		const chunks = await Promise.all(
			[2, 3, 4].map((page) =>
				runImportPhase(
					emdash,
					{ ...body, cursor: { postTypeIndex: 0, page }, parallel: true },
					config,
					["post"],
					manifest,
				),
			),
		);

		expect(chunks.flatMap((chunk) => chunk.result.errors)).toEqual([]);
		expect(await posts(db)).toHaveLength(40);
		expect(await registered(db)).toHaveLength(40);
		const bylines = await db.selectFrom("_emdash_bylines").select("slug").execute();
		expect(bylines).toHaveLength(2);
	});

	it("records a post whose slug another page took first as one that already existed", async () => {
		const emdash = emdashFor(db);
		const registry = new ImportSourceRepository(db, `${SOURCE}/`);
		await importContent(
			[item(1, { slug: "novo-post" })],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);
		await registry.claim("post", "2", "01JUNWRITTEN0000000000000", { collection: "post" });

		const first = await importContent(
			[item(2, { slug: "novo-post" })],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);
		const again = await importContent(
			[item(2, { slug: "novo-post" })],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(first.result.errors).toEqual([]);
		expect(first.result.skippedPreexisting?.map((row) => row.sourceId)).toEqual(["2"]);
		expect(again.result.errors).toEqual([]);
		expect(again.result.skippedPreexisting?.map((row) => row.sourceId)).toEqual(["2"]);
		const row = await registry.get("post", "2");
		expect(row).toMatchObject({ preexisting: true, pending: false });
		expect(await posts(db)).toHaveLength(1);
	});

	it("reports a post another run finished while this one looked up its slug as already imported", async () => {
		const emdash = emdashFor(db);
		const registry = new ImportSourceRepository(db, `${SOURCE}/`);
		await importContent(
			[item(1, { slug: "novo-post" })],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);
		const [taken] = await posts(db);
		await registry.claim("post", "2", "01JCLAIMED00000000000000", { collection: "post" });
		const settle = registry.settlePreexisting.bind(registry);
		vi.spyOn(registry, "settlePreexisting").mockImplementation(async (...args) => {
			await registry.settle("post", "2", "01JCLAIMED00000000000000", taken!.id);
			return settle(...args);
		});

		const { result } = await importContent(
			[item(2, { slug: "novo-post" })],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.errors).toEqual([]);
		expect(result.skippedPreexisting ?? []).toEqual([]);
		expect(result.skipped).toBe(1);
		expect(await registry.get("post", "2")).toMatchObject({ preexisting: false, pending: false });
	});
});
