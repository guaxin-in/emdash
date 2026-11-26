import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleContentCreate } from "../../../src/api/handlers/content.js";
import {
	importContent,
	type WpPluginImportConfig,
} from "../../../src/astro/routes/api/import/wordpress-plugin/execute.js";
import type { EmDashHandlers, EmDashManifest } from "../../../src/astro/types.js";
import { ContentRepository } from "../../../src/database/repositories/content.js";
import { ImportSourceRepository } from "../../../src/database/repositories/import-source.js";
import type { Database } from "../../../src/database/types.js";
import { importCommentsFromPlugin, type PluginComment } from "../../../src/import/comments.js";
import type { NormalizedItem } from "../../../src/import/types.js";
import { setupTestDatabaseWithCollections, teardownTestDatabase } from "../../utils/test-db.js";

const SOURCE = "https://wp.example.com";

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

async function slugs(db: Kysely<Database>, table = "ec_post") {
	const rows = await db
		// eslint-disable-next-line typescript/no-explicit-any -- dynamic ec_ table not in the static schema
		.selectFrom(table as any)
		.select(["slug"])
		.execute();
	return (rows as Array<{ slug: string }>).map((row) => row.slug).toSorted();
}

describe("WordPress posts with a slug the CMS already has", () => {
	let db: Kysely<Database>;
	let registry: ImportSourceRepository;
	let emdash: EmDashHandlers;

	const run = (items: NormalizedItem[], seed?: Map<string, string>) =>
		importContent(items, config, emdash, manifest, undefined, seed, registry);

	beforeEach(async () => {
		db = await setupTestDatabaseWithCollections();
		registry = new ImportSourceRepository(db, `${SOURCE}/`);
		emdash = emdashFor(db);
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	it("imports a second WordPress post with the same slug under the slug with its WordPress id", async () => {
		const first = await run([item(1, { slug: "novo-post" }), item(2, { slug: "novo-post" })]);
		const again = await run([item(1, { slug: "novo-post" }), item(2, { slug: "novo-post" })]);

		expect(first.result.errors).toEqual([]);
		expect(first.result.imported).toBe(2);
		expect(first.result.skippedPreexisting ?? []).toEqual([]);
		expect(await slugs(db)).toEqual(["novo-post", "novo-post-2"]);
		expect(again.result.skipped).toBe(2);
		expect(await slugs(db)).toEqual(["novo-post", "novo-post-2"]);
		expect(await registry.get("post", "2")).toMatchObject({ preexisting: false, pending: false });
	});

	it("imports the post a page left half done after another page took its slug", async () => {
		await run([item(1, { slug: "novo-post" })]);
		await registry.claim("post", "2", "01JUNWRITTEN0000000000000", { collection: "post" });

		const { result } = await run([item(2, { slug: "novo-post" })]);

		expect(result.errors).toEqual([]);
		expect(result.imported).toBe(1);
		expect(await slugs(db)).toEqual(["novo-post", "novo-post-2"]);
		expect(await registry.get("post", "2")).toMatchObject({ preexisting: false, pending: false });
	});

	it("leaves a post the CMS already had alone, and links its comments to it on every run", async () => {
		const existing = await handleContentCreate(db, "post", {
			data: { title: "Sobre" },
			slug: "sobre",
		});
		const existingId = existing.success ? existing.data.item.id : "";

		const first = await run([item(5, { slug: "sobre", translationGroup: "g5" })]);
		const again = await run([item(5, { slug: "sobre", translationGroup: "g5" })]);

		for (const { result, contentIdMap, collectionByWpId } of [first, again]) {
			expect(result.skippedPreexisting?.map((row) => row.sourceId)).toEqual(["5"]);
			expect(contentIdMap.get(5)).toBe(existingId);
			expect(collectionByWpId.get(5)).toBe("post");
		}
		const translations = new Map<string, string>();
		await run([item(5, { slug: "sobre", translationGroup: "g5" })], translations);
		expect(translations.has("g5")).toBe(false);
		expect(await slugs(db)).toEqual(["sobre"]);
	});

	it("doesn't link comments to a post the CMS already had that is in the trash", async () => {
		const existing = await handleContentCreate(db, "post", {
			data: { title: "Sobre" },
			slug: "sobre",
		});
		await new ContentRepository(db).delete("post", existing.success ? existing.data.item.id : "");

		const { contentIdMap } = await run([item(5, { slug: "sobre" })]);

		expect(contentIdMap.has(5)).toBe(false);
	});

	it("imports a post an older run wrongly recorded as one that already existed", async () => {
		await run([item(1, { slug: "novo-post" })]);
		const firstId = (await registry.get("post", "1"))!.targetId;
		await registry.registerPreexisting("post", "2", firstId, { collection: "post" });

		const { result } = await run([item(2, { slug: "novo-post" })]);

		expect(result.errors).toEqual([]);
		expect(result.imported).toBe(1);
		expect(await slugs(db)).toEqual(["novo-post", "novo-post-2"]);
		const row = await registry.get("post", "2");
		expect(row).toMatchObject({ preexisting: false, pending: false });
		expect(row!.targetId).not.toBe(firstId);
	});

	it("finds a registered post in the collection it was imported into", async () => {
		const page = await handleContentCreate(db, "page", { data: { title: "Sobre" }, slug: "sobre" });
		const pageId = page.success ? page.data.item.id : "";
		await registry.claim("post", "7", pageId, { collection: "page" });
		await registry.confirm("post", "7", { completed: true });

		const { result, contentIdMap, collectionByWpId } = await run([item(7, { slug: "sobre" })]);

		expect(result.skippedTrashed ?? []).toEqual([]);
		expect(contentIdMap.get(7)).toBe(pageId);
		expect(collectionByWpId.get(7)).toBe("page");
	});

	it("doesn't copy a comment the post already had", async () => {
		const created = await handleContentCreate(db, "post", {
			data: { title: "Sobre" },
			slug: "sobre",
		});
		const postId = created.success ? created.data.item.id : "";
		const comment: PluginComment = {
			id: 100,
			post_id: 5,
			parent_id: null,
			author_name: "Ana",
			author_email: "ana@example.com",
			body: "Adorei",
			date_gmt: "2026-01-02T10:00:00Z",
			status: "approved",
		} as PluginComment;
		await importCommentsFromPlugin([comment], db, new Map([[5, postId]]), new Map([[5, "post"]]));

		const result = await importCommentsFromPlugin(
			[comment],
			db,
			new Map([[5, postId]]),
			new Map([[5, "post"]]),
			undefined,
			registry,
		);

		expect(result.imported).toBe(0);
		expect(result.skipped).toBe(1);
		expect(await db.selectFrom("_emdash_comments").select("id").execute()).toHaveLength(1);
		expect(await registry.get("comment", "100")).toMatchObject({ preexisting: true });
	});

	it("imports the later of two WordPress posts an older run took as the same post the CMS already had", async () => {
		const existing = await handleContentCreate(db, "post", {
			data: { title: "Sobre" },
			slug: "sobre",
		});
		const existingId = existing.success ? existing.data.item.id : "";
		await registry.registerPreexisting("post", "3", existingId, { collection: "post" });
		await registry.registerPreexisting("post", "4", existingId, { collection: "post" });

		const { result } = await run([item(3, { slug: "sobre" }), item(4, { slug: "sobre" })]);

		expect(result.errors).toEqual([]);
		expect(result.imported).toBe(1);
		expect(result.skippedPreexisting?.map((row) => row.sourceId)).toEqual(["3"]);
		expect(await slugs(db)).toEqual(["sobre", "sobre-4"]);
		expect(await registry.get("post", "3")).toMatchObject({
			preexisting: true,
			targetId: existingId,
		});
	});

	it("picks another slug when the one with the WordPress id is taken too", async () => {
		await handleContentCreate(db, "post", { data: { title: "Outro" }, slug: "novo-post-2" });

		const { result } = await run([item(1, { slug: "novo-post" }), item(2, { slug: "novo-post" })]);
		const again = await run([item(1, { slug: "novo-post" }), item(2, { slug: "novo-post" })]);

		expect(result.errors).toEqual([]);
		expect(await slugs(db)).toEqual(["novo-post", "novo-post-2", "novo-post-2-2"]);
		expect(again.result.errors).toEqual([]);
		expect(again.result.skipped).toBe(2);
	});

	it("keeps the WordPress slug of a wrongly recorded post when nothing else has it now", async () => {
		await run([item(1, { slug: "novo-post" })]);
		const firstId = (await registry.get("post", "1"))!.targetId;
		await registry.registerPreexisting("post", "2", firstId, { collection: "post" });
		await db
			.updateTable("_emdash_import_sources")
			.set({ created_at: "2020-01-01T00:00:00.000Z", collection: "page" })
			.where("source_id", "=", "2")
			.execute();

		await run([item(2, { slug: "outro" })]);

		expect(await slugs(db)).toEqual(["novo-post", "outro"]);
		const row = await db
			.selectFrom("_emdash_import_sources")
			.select(["created_at", "collection"])
			.where("source_id", "=", "2")
			.executeTakeFirstOrThrow();
		expect(row.collection).toBe("post");
		expect(row.created_at > "2026-01-01").toBe(true);
	});

	it("imports the later of two posts that pages running at once both took as the same post the CMS had", async () => {
		const existing = await handleContentCreate(db, "post", {
			data: { title: "Sobre" },
			slug: "sobre",
		});
		const existingId = existing.success ? existing.data.item.id : "";
		const rival = new ImportSourceRepository(db, `${SOURCE}/`);
		const register = registry.registerPreexisting.bind(registry);
		registry.registerPreexisting = async (kind, sourceId, targetId, options) => {
			await register(kind, sourceId, targetId, options);
			if (sourceId === "4")
				await rival.registerPreexisting("post", "3", existingId, { collection: "post" });
		};

		const { result } = await run([item(4, { slug: "sobre" })]);

		expect(result.errors).toEqual([]);
		expect(result.imported).toBe(1);
		expect(await slugs(db)).toEqual(["sobre", "sobre-4"]);
		expect(await registry.get("post", "4")).toMatchObject({ preexisting: false, pending: false });
	});

	it("imports two WordPress comments that look the same", async () => {
		const created = await handleContentCreate(db, "post", {
			data: { title: "Sobre" },
			slug: "sobre",
		});
		const postId = created.success ? created.data.item.id : "";
		const comment = (id: number) =>
			({
				id,
				post_id: 5,
				parent_id: null,
				author_name: "Ana",
				author_email: "ana@example.com",
				body: "Obrigado!",
				date_gmt: "2026-01-02T10:00:00Z",
				status: "approved",
			}) as PluginComment;

		const result = await importCommentsFromPlugin(
			[comment(100), comment(101)],
			db,
			new Map([[5, postId]]),
			new Map([[5, "post"]]),
			undefined,
			registry,
		);

		expect(result.imported).toBe(2);
		expect(await db.selectFrom("_emdash_comments").select("id").execute()).toHaveLength(2);
	});

	it("keeps the WordPress id at the end of a long slug", async () => {
		const long = `${"cuidados-com-o-pelo-do-cachorro-".repeat(3)}no-inverno`;

		const { result } = await run([item(1, { slug: long }), item(1234, { slug: long })]);

		expect(result.errors).toEqual([]);
		expect(await slugs(db)).toEqual([long, `${long}-1234`]);
	});

	it("skips a post an older run recorded on another post's CMS post when the run does not skip existing posts", async () => {
		await run([item(1, { slug: "novo-post" })]);
		const firstId = (await registry.get("post", "1"))!.targetId;
		await registry.registerPreexisting("post", "2", firstId, { collection: "post" });

		const { result } = await importContent(
			[item(2, { slug: "novo-post" })],
			{ ...config, skipExisting: false },
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.errors).toEqual([]);
		expect(result.skipped).toBe(1);
		expect(await registry.get("post", "2")).toMatchObject({ preexisting: true, targetId: firstId });
	});

	it("counts a post another run is importing as skipped, not trashed", async () => {
		await run([item(1, { slug: "novo-post" })]);
		const firstId = (await registry.get("post", "1"))!.targetId;
		await registry.registerPreexisting("post", "2", firstId, { collection: "post" });
		const rival = new ImportSourceRepository(db, `${SOURCE}/`);
		const reclaim = registry.reclaim.bind(registry);
		registry.reclaim = async (kind, sourceId, wrongId, targetId, options) => {
			await rival.reclaim(kind, sourceId, wrongId, "other-run", options);
			return reclaim(kind, sourceId, wrongId, targetId, options);
		};

		const { result } = await run([item(2, { slug: "novo-post" })]);

		expect(result.errors).toEqual([]);
		expect(result.skipped).toBe(1);
		expect(result.skippedTrashed ?? []).toEqual([]);
	});

	it("skips a post recorded in a collection the site no longer has", async () => {
		await run([item(1, { slug: "novo-post" })]);
		await registry.registerPreexisting("post", "2", "gone-post", { collection: "gone" });
		await db
			.updateTable("_emdash_import_sources")
			.set({ collection: "gone" })
			.where("source_id", "=", "1")
			.execute();

		const { result } = await run([item(1, { slug: "novo-post" }), item(2, { slug: "outro" })]);

		expect(result.errors).toEqual([]);
		expect(result.skipped).toBe(2);
	});
});
