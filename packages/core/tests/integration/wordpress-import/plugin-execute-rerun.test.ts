import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const wp = vi.hoisted(() => ({
	taxonomies: vi.fn(),
	contentPage: vi.fn(),
	menus: vi.fn(),
	options: vi.fn(),
}));

vi.mock("#import/sources/wordpress-plugin.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../src/import/sources/wordpress-plugin.js")>()),
	fetchPluginTaxonomies: wp.taxonomies,
	fetchPluginContentPage: wp.contentPage,
	fetchPluginMenus: wp.menus,
	fetchPluginOptions: wp.options,
}));

import { handleContentCreate, handleContentSchedule } from "../../../src/api/handlers/content.js";
import { handleTaxonomyCreate } from "../../../src/api/handlers/taxonomies.js";
import {
	buildTaxonomyPlan,
	importContent,
	runImportPhase,
	type WpPluginImportConfig,
} from "../../../src/astro/routes/api/import/wordpress-plugin/execute.js";
import type { EmDashHandlers, EmDashManifest } from "../../../src/astro/types.js";
import { ContentRepository } from "../../../src/database/repositories/content.js";
import { ImportSourceRepository } from "../../../src/database/repositories/import-source.js";
import { OptionsRepository } from "../../../src/database/repositories/options.js";
import { TaxonomyRepository } from "../../../src/database/repositories/taxonomy.js";
import type { Database } from "../../../src/database/types.js";
import { importCommentsFromPlugin, type PluginComment } from "../../../src/import/comments.js";
import { importMenusFromPlugin, type PluginMenu } from "../../../src/import/menus.js";
import type { NormalizedItem } from "../../../src/import/types.js";
import {
	preImportWxrTaxonomies,
	type TaxonomyImportPlan,
} from "../../../src/import/wxr-taxonomies.js";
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

function makeConfig(overrides: Partial<WpPluginImportConfig> = {}): WpPluginImportConfig {
	return {
		postTypeMappings: { post: { collection: "post", enabled: true } },
		skipExisting: true,
		...overrides,
	};
}

function makeEmdash(db: Kysely<Database>): EmDashHandlers {
	return {
		db,
		handleContentCreate: (collection: string, body: { data: Record<string, unknown> }) =>
			handleContentCreate(db, collection, body),
	} as unknown as EmDashHandlers;
}

const manifest = { collections: { post: {} } } as unknown as EmDashManifest;

async function createTopicPlan(db: Kysely<Database>): Promise<TaxonomyImportPlan> {
	await handleTaxonomyCreate(db, {
		name: "topic",
		label: "Topics",
		hierarchical: false,
		collections: ["post"],
	});
	return preImportWxrTaxonomies(
		db,
		[],
		[],
		[],
		[
			{ id: 1, taxonomy: "topic", slug: "news", name: "News" },
			{ id: 2, taxonomy: "topic", slug: "tips", name: "Tips" },
		],
		undefined,
	);
}

async function termSlugs(db: Kysely<Database>, entryId: string): Promise<string[]> {
	const terms = await new TaxonomyRepository(db).getTermsForEntry("post", entryId, "topic");
	return terms.map((term) => term.slug).toSorted();
}

async function postRows(db: Kysely<Database>) {
	return (
		db
			// eslint-disable-next-line typescript/no-explicit-any -- dynamic ec_ table not in the static schema
			.selectFrom("ec_post" as any)
			.select(["id", "slug", "title", "deleted_at"])
			.execute() as Promise<Array<{ id: string; slug: string; title: string; deleted_at: string }>>
	);
}

describe("WordPress import rerun", () => {
	let db: Kysely<Database>;
	let registry: ImportSourceRepository;

	beforeEach(async () => {
		db = await setupTestDatabaseWithCollections();
		registry = new ImportSourceRepository(db, `${SOURCE}/`);
		for (const mock of Object.values(wp)) mock.mockReset();
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	describe("bylines", () => {
		it("reuses the byline of a WordPress author across chunks and runs", async () => {
			const emdash = makeEmdash(db);
			await importContent(
				[makeItem({ sourceId: 1, slug: "a", author: "alice" })],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);
			await importContent(
				[makeItem({ sourceId: 2, slug: "b", author: "alice" })],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);
			await importContent(
				[makeItem({ sourceId: 3, slug: "c", author: "alice" })],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);

			const bylines = await db.selectFrom("_emdash_bylines").select("slug").execute();
			expect(bylines.map((b) => b.slug)).toEqual(["alice"]);
		});
	});

	describe("crash recovery", () => {
		/** Kill the run at the first registry write for `kind` made once its CMS row exists. */
		function dieOnceAfterCreate(
			kind: string,
			table: "_emdash_bylines" | "_emdash_comments" | "_emdash_menu_items",
		) {
			let died = false;
			const kill = async (calledKind: string) => {
				if (died || calledKind !== kind) return;
				const row = await db.selectFrom(table).select("id").executeTakeFirst();
				if (!row) return;
				died = true;
				throw new Error("Worker died");
			};
			const register = registry.register.bind(registry);
			const confirm = registry.confirm.bind(registry);
			vi.spyOn(registry, "register").mockImplementation(async (...args) => {
				await kill(args[0]);
				return register(...args);
			});
			vi.spyOn(registry, "confirm").mockImplementation(async (...args) => {
				await kill(args[0]);
				return confirm(...args);
			});
		}

		it("creates one byline when a run dies before confirming it", async () => {
			const emdash = makeEmdash(db);
			dieOnceAfterCreate("byline", "_emdash_bylines");

			const first = await importContent(
				[makeItem({ sourceId: 1, slug: "a", author: "alice" })],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);
			expect(first.result.errors).toHaveLength(1);
			await importContent(
				[makeItem({ sourceId: 1, slug: "a", author: "alice" })],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);

			const bylines = await db.selectFrom("_emdash_bylines").select(["id", "slug"]).execute();
			expect(bylines.map((b) => b.slug)).toEqual(["alice"]);
			expect(await registry.get("byline", "alice")).toMatchObject({
				targetId: bylines[0]!.id,
				pending: false,
				completed: true,
			});
		});

		it("reuses the term when a run dies before registering it", async () => {
			wp.taxonomies.mockResolvedValue([
				{
					name: "topic",
					label: "Topics",
					hierarchical: false,
					post_types: ["post"],
					terms: [{ id: 11, name: "News", slug: "news", description: "" }],
				},
			]);
			const emdash = makeEmdash(db);
			vi.spyOn(registry, "register").mockRejectedValueOnce(new Error("Worker died"));

			await expect(buildTaxonomyPlan(emdash, SOURCE, "t", makeConfig(), registry)).rejects.toThrow(
				"Worker died",
			);
			const second = await buildTaxonomyPlan(emdash, SOURCE, "t", makeConfig(), registry);

			const terms = await db
				.selectFrom("taxonomies")
				.select("id")
				.where("name", "=", "topic")
				.execute();
			expect(terms).toHaveLength(1);
			expect(second.plan.termIdByNameAndSlug.get("topic")?.get("news")).toBe(terms[0]!.id);
			expect((await registry.get("term", "11"))?.targetId).toBe(terms[0]!.id);
		});

		it("creates one comment when a run dies before confirming it", async () => {
			const { contentIdMap, collectionByWpId } = await importContent(
				[makeItem({ sourceId: 10, slug: "commented" })],
				makeConfig(),
				makeEmdash(db),
				manifest,
				undefined,
				undefined,
				registry,
			);
			const comment: PluginComment = {
				id: 100,
				post_id: 10,
				parent_id: null,
				author_name: "Alice",
				author_email: "alice@example.com",
				body: "First!",
				date_gmt: "2026-01-02T10:00:00Z",
				status: "approved",
			};
			dieOnceAfterCreate("comment", "_emdash_comments");

			const first = await importCommentsFromPlugin(
				[comment],
				db,
				contentIdMap,
				collectionByWpId,
				undefined,
				registry,
			);
			expect(first.errors).toHaveLength(1);
			const rootIds = new Map<number, string>();
			await importCommentsFromPlugin(
				[comment],
				db,
				contentIdMap,
				collectionByWpId,
				rootIds,
				registry,
			);

			const rows = await db.selectFrom("_emdash_comments").select("id").execute();
			expect(rows).toHaveLength(1);
			expect(rootIds.get(100)).toBe(rows[0]!.id);
			expect(await registry.get("comment", "100")).toMatchObject({
				targetId: rows[0]!.id,
				pending: false,
				completed: true,
			});
		});

		it("creates a comment registered by a run that died before inserting it", async () => {
			const { contentIdMap, collectionByWpId } = await importContent(
				[makeItem({ sourceId: 10, slug: "commented" })],
				makeConfig(),
				makeEmdash(db),
				manifest,
				undefined,
				undefined,
				registry,
			);
			await registry.register("comment", "100", "01JCOMMENTPENDING000000000", { pending: true });

			const result = await importCommentsFromPlugin(
				[
					{
						id: 100,
						post_id: 10,
						parent_id: null,
						author_name: "Alice",
						author_email: "alice@example.com",
						body: "First!",
						date_gmt: "2026-01-02T10:00:00Z",
						status: "approved",
					},
				],
				db,
				contentIdMap,
				collectionByWpId,
				undefined,
				registry,
			);

			expect(result.imported).toBe(1);
			expect(await db.selectFrom("_emdash_comments").select("id").execute()).toEqual([
				{ id: "01JCOMMENTPENDING000000000" },
			]);
			expect((await registry.get("comment", "100"))?.pending).toBe(false);
		});

		it("creates one menu item when a run dies before confirming it", async () => {
			const menuItem = {
				id: 1,
				parent_id: null,
				sort_order: 1,
				type: "custom" as const,
				object: null,
				object_id: null,
				url: "https://wp.example.com/1",
				title: "Item 1",
				target: null,
				classes: null,
			};
			const menu: PluginMenu = { id: 5, name: "primary", label: "Primary", items: [menuItem] };
			dieOnceAfterCreate("menu_item", "_emdash_menu_items");

			const first = await importMenusFromPlugin([menu], db, new Map(), registry);
			expect(first.errors).toHaveLength(1);
			await importMenusFromPlugin([menu], db, new Map(), registry);

			const rows = await db.selectFrom("_emdash_menu_items").select("id").execute();
			expect(rows).toHaveLength(1);
			expect(await registry.get("menu_item", "1")).toMatchObject({
				targetId: rows[0]!.id,
				pending: false,
				completed: true,
			});
		});
	});

	describe("posts", () => {
		it("does not create a post twice", async () => {
			const emdash = makeEmdash(db);
			const items = [makeItem({ sourceId: 1, slug: "hello" })];

			await importContent(items, makeConfig(), emdash, manifest, undefined, undefined, registry);
			const second = await importContent(
				items,
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);

			expect(second.result).toMatchObject({ imported: 0, skipped: 1, errors: [] });
			expect(await postRows(db)).toHaveLength(1);
			expect(second.contentIdMap.get(1)).toBeDefined();
		});

		it("attaches the terms of a post interrupted before them on the next run", async () => {
			const emdash = makeEmdash(db);
			const item = makeItem({ sourceId: 1, slug: "hello", customTaxonomies: { topic: ["news"] } });

			const first = await importContent(
				[item],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);
			const id = first.contentIdMap.get(1)!;
			expect(await termSlugs(db, id)).toEqual([]);
			expect((await registry.get("post", "1"))?.completed).toBe(false);

			const plan = await createTopicPlan(db);
			await importContent([item], makeConfig(), emdash, manifest, plan, undefined, registry);

			expect(await termSlugs(db, id)).toEqual(["news"]);
			expect((await registry.get("post", "1"))?.completed).toBe(true);
		});

		it("schedules on the next run a future post whose scheduling failed, and only then completes it", async () => {
			const future = new Date(Date.now() + 86_400_000);
			const item = makeItem({
				sourceId: 1,
				slug: "later",
				status: "future",
				date: future,
				customTaxonomies: { topic: ["news"] },
			});
			const plan = await createTopicPlan(db);
			const withSchedule = (
				schedule: (collection: string, id: string, at: string) => Promise<unknown>,
			) => ({ ...makeEmdash(db), handleContentSchedule: schedule }) as unknown as EmDashHandlers;

			const first = await importContent(
				[item],
				makeConfig(),
				withSchedule(async () => ({ success: false, error: { message: "cut" } })),
				manifest,
				plan,
				undefined,
				registry,
			);
			const id = first.contentIdMap.get(1)!;
			expect(first.result.errors.map(({ error }) => error)).toEqual([
				"Imported as draft but failed to schedule: cut",
			]);
			expect((await registry.get("post", "1"))?.completed).toBe(false);

			await importContent(
				[item],
				makeConfig(),
				withSchedule((collection, entry, at) => handleContentSchedule(db, collection, entry, at)),
				manifest,
				plan,
				undefined,
				registry,
			);

			const post = await new ContentRepository(db).findById("post", id);
			expect(post?.status).toBe("scheduled");
			expect(post?.scheduledAt).toBe(future.toISOString());
			expect((await registry.get("post", "1"))?.completed).toBe(true);
		});

		it("leaves a term removed in the CMS removed on a completed post", async () => {
			const emdash = makeEmdash(db);
			const plan = await createTopicPlan(db);
			const item = makeItem({
				sourceId: 1,
				slug: "hello",
				customTaxonomies: { topic: ["news", "tips"] },
			});

			const first = await importContent(
				[item],
				makeConfig(),
				emdash,
				manifest,
				plan,
				undefined,
				registry,
			);
			const id = first.contentIdMap.get(1)!;
			expect(await termSlugs(db, id)).toEqual(["news", "tips"]);

			const taxonomies = new TaxonomyRepository(db);
			const tips = await taxonomies.findBySlug("topic", "tips");
			await taxonomies.detachFromEntry("post", id, tips!.id);

			await importContent([item], makeConfig(), emdash, manifest, plan, undefined, registry);
			expect(await termSlugs(db, id)).toEqual(["news"]);
		});

		it("skips and reports a post that was trashed in the CMS", async () => {
			const emdash = makeEmdash(db);
			const item = makeItem({ sourceId: 1, slug: "hello", title: "Hello" });
			const first = await importContent(
				[item],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);
			await new ContentRepository(db).delete("post", first.contentIdMap.get(1)!);

			const second = await importContent(
				[item],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);

			expect(second.result.errors).toEqual([]);
			expect(second.result.imported).toBe(0);
			expect(second.result.skippedTrashed).toEqual([
				{ kind: "post", sourceId: "1", title: "Hello", collection: "post", slug: "hello" },
			]);
			expect(second.contentIdMap.has(1)).toBe(false);
			expect(await postRows(db)).toHaveLength(1);
		});

		it("skips and reports a post deleted for good in the CMS", async () => {
			const emdash = makeEmdash(db);
			const item = makeItem({ sourceId: 1, slug: "hello", title: "Hello" });
			const first = await importContent(
				[item],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);
			const content = new ContentRepository(db);
			await content.delete("post", first.contentIdMap.get(1)!);
			await content.permanentDelete("post", first.contentIdMap.get(1)!);

			const second = await importContent(
				[item],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);

			expect(second.result.imported).toBe(0);
			expect(second.result.skippedTrashed).toHaveLength(1);
			expect(await postRows(db)).toHaveLength(0);
		});

		it("leaves a post that already existed with the same slug untouched and reports it", async () => {
			const emdash = makeEmdash(db);
			const plan = await createTopicPlan(db);
			const created = await handleContentCreate(db, "post", {
				data: { title: "Written by hand" },
				slug: "hello",
			});
			expect(created.success).toBe(true);

			const result = await importContent(
				[
					makeItem({
						sourceId: 1,
						slug: "hello",
						title: "From WordPress",
						customTaxonomies: { topic: ["news"] },
					}),
				],
				makeConfig(),
				emdash,
				manifest,
				plan,
				undefined,
				registry,
			);

			expect(result.result.imported).toBe(0);
			expect(result.result.errors).toEqual([]);
			expect(result.result.skippedPreexisting).toEqual([
				{
					kind: "post",
					sourceId: "1",
					title: "From WordPress",
					collection: "post",
					slug: "hello",
				},
			]);
			const rows = await postRows(db);
			expect(rows).toHaveLength(1);
			expect(rows[0]!.title).toBe("Written by hand");
			expect(await termSlugs(db, rows[0]!.id)).toEqual([]);
			expect(await registry.get("post", "1")).toEqual({
				sourceId: "1",
				targetId: rows[0]!.id,
				collection: "post",
				sourceUrl: null,
				completed: true,
				preexisting: true,
				pending: false,
			});
			expect(
				await db
					.selectFrom("_emdash_import_sources")
					.select("collection")
					.where("source_id", "=", "1")
					.executeTakeFirst(),
			).toEqual({ collection: "post" });

			const rerun = await importContent(
				[
					makeItem({
						sourceId: 1,
						slug: "hello",
						title: "From WordPress",
						customTaxonomies: { topic: ["news"] },
					}),
				],
				makeConfig(),
				emdash,
				manifest,
				plan,
				undefined,
				registry,
			);

			expect(rerun.result.imported).toBe(0);
			expect(rerun.result.skippedPreexisting).toHaveLength(1);
			expect(rerun.result.skippedTrashed).toBeUndefined();
			const after = await postRows(db);
			expect(after).toHaveLength(1);
			expect(after[0]!.title).toBe("Written by hand");
			expect(await termSlugs(db, after[0]!.id)).toEqual([]);
		});

		it("registers a trashed post with the same slug as preexisting and never recreates it", async () => {
			const emdash = makeEmdash(db);
			const created = await handleContentCreate(db, "post", {
				data: { title: "Written by hand" },
				slug: "hello",
			});
			const id = created.success ? created.data.item.id : "";
			await new ContentRepository(db).delete("post", id);
			const item = makeItem({ sourceId: 1, slug: "hello", title: "From WordPress" });

			const first = await importContent(
				[item],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);
			await new ContentRepository(db).permanentDelete("post", id);
			const rerun = await importContent(
				[item],
				makeConfig(),
				emdash,
				manifest,
				undefined,
				undefined,
				registry,
			);

			expect(first.result.skippedPreexisting).toHaveLength(1);
			expect(rerun.result.skippedPreexisting).toHaveLength(1);
			expect(rerun.result.skippedTrashed).toBeUndefined();
			expect(rerun.result.imported).toBe(0);
			expect(await postRows(db)).toHaveLength(0);
			expect(await registry.get("post", "1")).toMatchObject({
				targetId: id,
				completed: true,
				preexisting: true,
			});
		});

		it("finishes a post whose creation failed after it was registered", async () => {
			const emdash = makeEmdash(db);
			const plan = await createTopicPlan(db);
			const item = makeItem({ sourceId: 1, slug: "hello", customTaxonomies: { topic: ["news"] } });
			const crashing = {
				...emdash,
				handleContentCreate: () => Promise.reject(new Error("Worker died")),
			} as unknown as EmDashHandlers;

			const first = await importContent(
				[item],
				makeConfig(),
				crashing,
				manifest,
				plan,
				undefined,
				registry,
			);
			expect(first.result.errors).toHaveLength(1);
			const pending = await registry.get("post", "1");
			expect(pending).toMatchObject({ pending: true, completed: false, preexisting: false });

			const rerun = await importContent(
				[item],
				makeConfig(),
				emdash,
				manifest,
				plan,
				undefined,
				registry,
			);

			expect(rerun.result).toMatchObject({ imported: 1, errors: [] });
			expect(rerun.result.skippedPreexisting).toBeUndefined();
			const rows = await postRows(db);
			expect(rows.map((row) => row.id)).toEqual([pending!.targetId]);
			expect(rerun.contentIdMap.get(1)).toBe(pending!.targetId);
			expect(await termSlugs(db, pending!.targetId)).toEqual(["news"]);
			expect(await registry.get("post", "1")).toMatchObject({
				targetId: pending!.targetId,
				pending: false,
				completed: true,
				preexisting: false,
			});
		});

		it("finishes a post created by a run that died before confirming it", async () => {
			const emdash = makeEmdash(db);
			const plan = await createTopicPlan(db);
			const item = makeItem({ sourceId: 1, slug: "hello", customTaxonomies: { topic: ["news"] } });
			vi.spyOn(registry, "confirm").mockRejectedValueOnce(new Error("Worker died"));

			const first = await importContent(
				[item],
				makeConfig(),
				emdash,
				manifest,
				plan,
				undefined,
				registry,
			);
			expect(first.result.errors).toHaveLength(1);
			const [created] = await postRows(db);
			expect(await termSlugs(db, created!.id)).toEqual([]);

			const rerun = await importContent(
				[item],
				makeConfig(),
				emdash,
				manifest,
				plan,
				undefined,
				registry,
			);

			expect(rerun.result).toMatchObject({ imported: 0, skipped: 1, errors: [] });
			expect(rerun.result.skippedPreexisting).toBeUndefined();
			expect(rerun.result.skippedTrashed).toBeUndefined();
			expect((await postRows(db)).map((row) => row.id)).toEqual([created!.id]);
			expect(rerun.contentIdMap.get(1)).toBe(created!.id);
			expect(await termSlugs(db, created!.id)).toEqual(["news"]);
			expect(await registry.get("post", "1")).toMatchObject({
				targetId: created!.id,
				pending: false,
				completed: true,
				preexisting: false,
			});
		});

		it("does not mark an imported post as preexisting", async () => {
			const emdash = makeEmdash(db);
			const item = makeItem({ sourceId: 1, slug: "hello" });

			await importContent([item], makeConfig(), emdash, manifest, undefined, undefined, registry);
			await importContent([item], makeConfig(), emdash, manifest, undefined, undefined, registry);

			expect((await registry.get("post", "1"))?.preexisting).toBe(false);
		});

		it("reports a failing term attach in errors", async () => {
			const emdash = makeEmdash(db);
			const plan = await createTopicPlan(db);
			const broken: TaxonomyImportPlan = {
				...plan,
				termIdByNameAndSlug: {
					get() {
						throw new Error("term lookup exploded");
					},
				} as unknown as TaxonomyImportPlan["termIdByNameAndSlug"],
			};

			const { result } = await importContent(
				[makeItem({ sourceId: 1, slug: "hello", customTaxonomies: { topic: ["news"] } })],
				makeConfig(),
				emdash,
				manifest,
				broken,
				undefined,
				registry,
			);

			expect(result.errors).toHaveLength(1);
			expect(result.errors[0]!.error).toContain("term lookup exploded");
			expect((await registry.get("post", "1"))?.completed).toBe(false);
		});
	});

	describe("terms", () => {
		const taxonomies = [
			{
				name: "topic",
				label: "Topics",
				hierarchical: false,
				post_types: ["post"],
				terms: [
					{ id: 11, name: "News", slug: "news", description: "" },
					{ id: 12, name: "Tips", slug: "tips", description: "" },
				],
			},
		];

		it("registers terms and does not recreate one deleted in the CMS", async () => {
			wp.taxonomies.mockResolvedValue(taxonomies);
			const emdash = makeEmdash(db);

			const first = await buildTaxonomyPlan(emdash, SOURCE, "t", makeConfig(), registry);
			const newsId = first.plan.termIdByNameAndSlug.get("topic")?.get("news");
			expect(newsId).toBeDefined();
			expect((await registry.get("term", "11"))?.targetId).toBe(newsId);

			const repo = new TaxonomyRepository(db);
			const tips = await repo.findBySlug("topic", "tips");
			await repo.delete(tips!.id);

			const second = await buildTaxonomyPlan(emdash, SOURCE, "t", makeConfig(), registry);
			expect(await repo.findBySlug("topic", "tips")).toBeNull();
			expect(second.plan.termIdByNameAndSlug.get("topic")?.get("news")).toBe(newsId);
			expect(second.plan.termIdByNameAndSlug.get("topic")?.has("tips")).toBe(false);
		});

		it("finds a term renamed in the CMS in later content chunks", async () => {
			wp.taxonomies.mockResolvedValue(taxonomies);
			const emdash = makeEmdash(db);
			const body = { url: SOURCE, token: "t", config: {}, phase: "content" as const };
			wp.contentPage.mockResolvedValueOnce({
				items: [makeItem({ sourceId: 1, slug: "first", customTaxonomies: { topic: ["news"] } })],
				totalPages: 2,
			});
			await runImportPhase(emdash, body, makeConfig(), ["post"], manifest);

			const repo = new TaxonomyRepository(db);
			const news = await repo.findBySlug("topic", "news");
			await repo.update(news!.id, { slug: "noticias" });

			wp.contentPage.mockResolvedValueOnce({
				items: [makeItem({ sourceId: 2, slug: "second", customTaxonomies: { topic: ["news"] } })],
				totalPages: 2,
			});
			const chunk = await runImportPhase(
				emdash,
				{ ...body, cursor: { postTypeIndex: 0, page: 2 } },
				makeConfig(),
				["post"],
				manifest,
			);

			expect(chunk.result.errors).toEqual([]);
			const second = (await postRows(db)).find((row) => row.slug === "second")!;
			expect(await termSlugs(db, second.id)).toEqual(["noticias"]);
		});
	});

	describe("comments", () => {
		const comment: PluginComment = {
			id: 100,
			post_id: 10,
			parent_id: null,
			author_name: "Alice",
			author_email: "alice@example.com",
			body: "First!",
			date_gmt: "2026-01-02T10:00:00Z",
			status: "pending",
		};

		it("recognizes an imported comment by its WordPress id after it was edited", async () => {
			const { contentIdMap, collectionByWpId } = await importContent(
				[makeItem({ sourceId: 10, slug: "commented" })],
				makeConfig(),
				makeEmdash(db),
				manifest,
				undefined,
				undefined,
				registry,
			);

			const first = await importCommentsFromPlugin(
				[comment],
				db,
				contentIdMap,
				collectionByWpId,
				undefined,
				registry,
			);
			expect(first.imported).toBe(1);

			await db
				.updateTable("_emdash_comments")
				.set({ body: "Edited by a moderator", status: "approved" })
				.execute();

			const rootIds = new Map<number, string>();
			const second = await importCommentsFromPlugin(
				[comment],
				db,
				contentIdMap,
				collectionByWpId,
				rootIds,
				registry,
			);
			expect(second).toMatchObject({ imported: 0, skipped: 1 });
			const rows = await db.selectFrom("_emdash_comments").select(["id", "body"]).execute();
			expect(rows).toEqual([{ id: rows[0]!.id, body: "Edited by a moderator" }]);
			expect(rootIds.get(100)).toBe(rows[0]!.id);
		});
	});

	describe("menus", () => {
		const item = (id: number, sortOrder: number, parentId: number | null = null) => ({
			id,
			parent_id: parentId,
			sort_order: sortOrder,
			type: "custom" as const,
			object: null,
			object_id: null,
			url: `https://wp.example.com/${id}`,
			title: `Item ${id}`,
			target: null,
			classes: null,
		});
		const menu = (items: PluginMenu["items"]): PluginMenu => ({
			id: 5,
			name: "primary",
			label: "Primary",
			items,
		});

		async function menuItemLabels(): Promise<string[]> {
			const rows = await db
				.selectFrom("_emdash_menu_items")
				.select("label")
				.orderBy("sort_order")
				.execute();
			return rows.map((row) => row.label);
		}

		it("adds only the missing items to a menu an earlier run left unfinished", async () => {
			await importMenusFromPlugin([menu([item(1, 1)])], db, new Map(), registry);
			await db.updateTable("_emdash_import_sources").set({ completed_at: null }).execute();

			const result = await importMenusFromPlugin(
				[menu([item(1, 1), item(2, 2, 1)])],
				db,
				new Map(),
				registry,
			);

			expect(result).toMatchObject({ menusCreated: 0, itemsCreated: 1, errors: [] });
			expect(await menuItemLabels()).toEqual(["Item 1", "Item 2"]);
			const rows = await db
				.selectFrom("_emdash_menu_items")
				.select(["id", "parent_id", "label"])
				.execute();
			const parent = rows.find((row) => row.label === "Item 1")!;
			expect(rows.find((row) => row.label === "Item 2")!.parent_id).toBe(parent.id);
			expect((await registry.get("menu", "5"))?.completed).toBe(true);
		});

		it("does not touch a completed menu", async () => {
			await importMenusFromPlugin([menu([item(1, 1)])], db, new Map(), registry);
			await db.deleteFrom("_emdash_menu_items").execute();

			const result = await importMenusFromPlugin(
				[menu([item(1, 1), item(2, 2)])],
				db,
				new Map(),
				registry,
			);

			expect(result).toMatchObject({ menusCreated: 0, itemsCreated: 0 });
			expect(await menuItemLabels()).toEqual([]);
		});

		it("creates a menu registered by a run that died before creating it", async () => {
			await registry.register("menu", "5", "01JMENUPENDING000000000000", { pending: true });

			const result = await importMenusFromPlugin([menu([item(1, 1)])], db, new Map(), registry);

			expect(result).toMatchObject({ menusCreated: 1, itemsCreated: 1, errors: [] });
			expect(result.preexisting).toBeUndefined();
			expect(result.deleted).toBeUndefined();
			expect(await db.selectFrom("_emdash_menus").select("id").execute()).toEqual([
				{ id: "01JMENUPENDING000000000000" },
			]);
			expect(await menuItemLabels()).toEqual(["Item 1"]);
			expect(await registry.get("menu", "5")).toMatchObject({
				pending: false,
				completed: true,
				preexisting: false,
			});
		});

		it("fills a menu created by a run that died before confirming it", async () => {
			vi.spyOn(registry, "confirm").mockRejectedValueOnce(new Error("Worker died"));

			const first = await importMenusFromPlugin([menu([item(1, 1)])], db, new Map(), registry);
			expect(first.errors).toHaveLength(1);
			const menus = await db.selectFrom("_emdash_menus").select("id").execute();
			expect(menus).toHaveLength(1);
			expect(await registry.get("menu", "5")).toMatchObject({ pending: true });

			const rerun = await importMenusFromPlugin(
				[menu([item(1, 1), item(2, 2)])],
				db,
				new Map(),
				registry,
			);

			expect(rerun).toMatchObject({ menusCreated: 0, itemsCreated: 2, errors: [] });
			expect(rerun.preexisting).toBeUndefined();
			expect(rerun.menuIdMap.get("primary")).toBe(menus[0]!.id);
			expect(await db.selectFrom("_emdash_menus").select("id").execute()).toEqual(menus);
			expect(await menuItemLabels()).toEqual(["Item 1", "Item 2"]);
			expect(await registry.get("menu", "5")).toMatchObject({
				targetId: menus[0]!.id,
				pending: false,
				completed: true,
				preexisting: false,
			});
		});

		it("leaves a menu that already existed with the same name untouched and reports it", async () => {
			await db
				.insertInto("_emdash_menus")
				.values({ id: "hand-made", name: "primary", label: "Hand made" })
				.execute();

			const result = await importMenusFromPlugin([menu([item(1, 1)])], db, new Map(), registry);

			expect(result).toMatchObject({ menusCreated: 0, itemsCreated: 0, errors: [] });
			expect(result.preexisting).toEqual([{ sourceId: "5", name: "primary", label: "Primary" }]);
			expect(await menuItemLabels()).toEqual([]);
			expect(await registry.get("menu", "5")).toEqual({
				sourceId: "5",
				targetId: "hand-made",
				collection: null,
				sourceUrl: null,
				completed: true,
				preexisting: true,
				pending: false,
			});

			await db.updateTable("_emdash_import_sources").set({ completed_at: null }).execute();
			const rerun = await importMenusFromPlugin(
				[menu([item(1, 1), item(2, 2)])],
				db,
				new Map(),
				registry,
			);

			expect(rerun).toMatchObject({ menusCreated: 0, itemsCreated: 0, errors: [] });
			expect(rerun.preexisting).toEqual([{ sourceId: "5", name: "primary", label: "Primary" }]);
			expect(await menuItemLabels()).toEqual([]);

			await db.deleteFrom("_emdash_menus").execute();
			const afterDelete = await importMenusFromPlugin(
				[menu([item(1, 1)])],
				db,
				new Map(),
				registry,
			);
			expect(afterDelete).toMatchObject({ menusCreated: 0, itemsCreated: 0 });
			expect(afterDelete.preexisting).toHaveLength(1);
			expect(afterDelete.deleted).toBeUndefined();
			expect(await db.selectFrom("_emdash_menus").select("id").execute()).toEqual([]);
		});
	});

	describe("phases", () => {
		it("reports a failed taxonomy plan in errors", async () => {
			wp.taxonomies.mockRejectedValue(new Error("taxonomies endpoint down"));
			wp.contentPage.mockResolvedValue({ items: [], totalPages: 1 });

			const chunk = await runImportPhase(
				makeEmdash(db),
				{ url: SOURCE, token: "t", config: {}, phase: "content" },
				makeConfig(),
				["post"],
				manifest,
			);

			expect(chunk.result.errors).toEqual([
				{ title: "Taxonomies", error: "taxonomies endpoint down" },
			]);
			expect(chunk.result.success).toBe(false);
		});

		it("reports failed menus and site settings in errors", async () => {
			wp.menus.mockRejectedValue(new Error("menus endpoint down"));
			wp.options.mockRejectedValue(new Error("options endpoint down"));

			const chunk = await runImportPhase(
				makeEmdash(db),
				{ url: SOURCE, token: "t", config: {}, phase: "finalize" },
				makeConfig(),
				["post"],
				manifest,
			);

			expect(chunk.result.errors).toEqual([
				{ title: "Menus", error: "menus endpoint down" },
				{ title: "Site settings", error: "options endpoint down" },
			]);
		});

		it("reports a preexisting menu in the finalize result", async () => {
			await db
				.insertInto("_emdash_menus")
				.values({ id: "hand-made", name: "primary", label: "Hand made" })
				.execute();
			wp.menus.mockResolvedValue([{ id: 5, name: "primary", label: "Primary", items: [] }]);

			const chunk = await runImportPhase(
				makeEmdash(db),
				{ url: SOURCE, token: "t", config: {}, phase: "finalize" },
				makeConfig({ importSiteTitle: false, importLogo: false }),
				["post"],
				manifest,
			);

			expect(chunk.result.skippedPreexisting).toEqual([
				{ kind: "menu", sourceId: "5", title: "Primary" },
			]);
		});

		it("does not write the site identity when its toggles are off", async () => {
			const options = new OptionsRepository(db);
			await options.set("site:title", "Kit site");
			wp.menus.mockResolvedValue([]);
			wp.options.mockResolvedValue({ blogname: "WordPress title", blogdescription: "Tagline" });

			await runImportPhase(
				makeEmdash(db),
				{ url: SOURCE, token: "t", config: {}, phase: "finalize" },
				makeConfig({ importSiteTitle: false, importLogo: false }),
				["post"],
				manifest,
			);

			expect(await options.get("site:title")).toBe("Kit site");
			expect(await options.get("site:tagline")).toBeNull();
			expect(wp.options).not.toHaveBeenCalled();
		});

		it("uses the registry for content chunks", async () => {
			wp.taxonomies.mockResolvedValue([]);
			wp.contentPage.mockResolvedValue({
				items: [makeItem({ sourceId: 1, slug: "hello", author: "alice" })],
				totalPages: 1,
			});
			const body = { url: `${SOURCE}/`, token: "t", config: {}, phase: "content" as const };

			await runImportPhase(makeEmdash(db), body, makeConfig(), ["post"], manifest);
			await new ContentRepository(db).delete("post", (await postRows(db))[0]!.id);
			const chunk = await runImportPhase(makeEmdash(db), body, makeConfig(), ["post"], manifest);

			expect(chunk.result.errors).toEqual([]);
			expect(chunk.result.skippedTrashed).toHaveLength(1);
		});
	});
});
