import { Role } from "@emdash-cms/auth";
import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleContentCreate } from "../../../src/api/handlers/content.js";
import { handleTaxonomyCreate } from "../../../src/api/handlers/taxonomies.js";
import { GET } from "../../../src/astro/routes/api/import/sources.js";
import {
	importContent,
	type WpPluginImportConfig,
} from "../../../src/astro/routes/api/import/wordpress-plugin/execute.js";
import type { EmDashHandlers, EmDashManifest } from "../../../src/astro/types.js";
import { BylineRepository } from "../../../src/database/repositories/byline.js";
import { ContentRepository } from "../../../src/database/repositories/content.js";
import { ImportSourceRepository } from "../../../src/database/repositories/import-source.js";
import { MediaRepository } from "../../../src/database/repositories/media.js";
import { TaxonomyRepository } from "../../../src/database/repositories/taxonomy.js";
import type { Database } from "../../../src/database/types.js";
import { importCommentsFromPlugin } from "../../../src/import/comments.js";
import { importMenusFromPlugin } from "../../../src/import/menus.js";
import { setupTestDatabaseWithCollections, teardownTestDatabase } from "../../utils/test-db.js";

const SOURCE = "https://wp.example.com";
const GONE = "01JZZZZZZZZZZZZZZZZZZZZZZZ";

interface Item {
	kind: string;
	sourceId: string;
	targetId: string;
	collection: string | null;
	sourceUrl: string | null;
	completedAt: string | null;
	createdAt: string;
	preexisting: boolean;
	pending: boolean;
	target: "present" | "trashed" | "missing";
}

describe("GET /_emdash/api/import/sources", () => {
	let db: Kysely<Database>;
	let registry: ImportSourceRepository;

	beforeEach(async () => {
		db = await setupTestDatabaseWithCollections();
		registry = new ImportSourceRepository(db, SOURCE);
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	async function call(query: string, role: number = Role.ADMIN) {
		const url = new URL(`http://localhost/_emdash/api/import/sources?${query}`);
		const response = await GET({
			url,
			request: new Request(url),
			locals: { emdash: { db }, user: { id: "admin", role } },
		} as unknown as Parameters<typeof GET>[0]);
		return { status: response.status, body: await response.json() };
	}

	async function listAll(query: string): Promise<Item[]> {
		const items: Item[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 50; page++) {
			const { status, body } = await call(
				`${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
			);
			expect(status).toBe(200);
			items.push(...body.data.items);
			cursor = body.data.nextCursor;
			if (!cursor) return items;
		}
		throw new Error("pagination did not end");
	}

	async function seedPosts() {
		const emdash = {
			db,
			handleContentCreate: (collection: string, body: { data: Record<string, unknown> }) =>
				handleContentCreate(db, collection, body),
		} as unknown as EmDashHandlers;
		const config: WpPluginImportConfig = {
			postTypeMappings: { post: { collection: "post", enabled: true } },
			skipExisting: true,
		};
		const item = (sourceId: number, slug: string) => ({
			sourceId,
			postType: "post",
			status: "publish" as const,
			slug,
			title: slug,
			content: [],
			date: new Date("2020-01-01T00:00:00Z"),
		});
		const { contentIdMap, collectionByWpId } = await importContent(
			[item(1, "kept"), item(2, "trashed"), item(3, "gone")],
			config,
			emdash,
			{ collections: { post: {} } } as unknown as EmDashManifest,
			undefined,
			undefined,
			registry,
		);
		const content = new ContentRepository(db);
		await content.delete("post", contentIdMap.get(2)!);
		await content.delete("post", contentIdMap.get(3)!);
		await content.permanentDelete("post", contentIdMap.get(3)!);
		return { contentIdMap, collectionByWpId };
	}

	it("reports the state of every registered post's target and when it was imported", async () => {
		const before = Date.now() - 1000;
		await seedPosts();

		const items = await listAll(`source=${encodeURIComponent(`${SOURCE}/`)}&kind=post`);

		expect(
			items
				.map((item) => [item.sourceId, item.collection, item.target])
				.toSorted(([a], [b]) => String(a).localeCompare(String(b))),
		).toEqual([
			["1", "post", "present"],
			["2", "post", "trashed"],
			["3", "post", "missing"],
		]);
		for (const item of items) {
			expect(Date.parse(item.createdAt)).toBeGreaterThanOrEqual(before);
			expect(item.completedAt).toBeNull();
		}
	});

	it("reports present and missing targets for every other kind", async () => {
		const { contentIdMap, collectionByWpId } = await seedPosts();
		await handleTaxonomyCreate(db, { name: "topic", label: "Topics", collections: ["post"] });
		const term = await new TaxonomyRepository(db).create({
			name: "topic",
			slug: "news",
			label: "News",
		});
		await registry.register("term", "11", term.id, { completed: true });
		await registry.register("term", "12", GONE, { completed: true });
		const byline = await new BylineRepository(db).create({ slug: "alice", displayName: "Alice" });
		await registry.register("byline", "alice", byline.id, { completed: true });
		await registry.register("byline", "bob", GONE, { completed: true });
		const media = await new MediaRepository(db).create({
			filename: "a.jpg",
			mimeType: "image/jpeg",
			storageKey: "a.jpg",
		});
		await registry.register("media", "21", media.id, {
			sourceUrl: `${SOURCE}/wp-content/uploads/a.jpg`,
			completed: true,
		});
		await registry.register("media", "22", GONE, { completed: true });
		await importMenusFromPlugin(
			[
				{
					id: 5,
					name: "primary",
					label: "Primary",
					items: [1, 2].map((id) => ({
						id,
						parent_id: null,
						sort_order: id,
						type: "custom" as const,
						object: null,
						object_id: null,
						url: `${SOURCE}/${id}`,
						title: `Item ${id}`,
						target: null,
						classes: null,
					})),
				},
			],
			db,
			new Map(),
			registry,
		);
		await registry.register("menu", "6", GONE, { completed: true });
		const itemTwo = await registry.get("menu_item", "2");
		await db.deleteFrom("_emdash_menu_items").where("id", "=", itemTwo!.targetId).execute();
		await importCommentsFromPlugin(
			[
				{
					id: 100,
					post_id: 1,
					parent_id: null,
					author_name: "Alice",
					author_email: "alice@example.com",
					body: "Hi",
					date_gmt: "2020-01-02T00:00:00Z",
					status: "approved",
				},
			],
			db,
			contentIdMap,
			collectionByWpId,
			undefined,
			registry,
		);
		await registry.register("comment", "101", GONE, { completed: true });

		const items = await listAll(`source=${encodeURIComponent(SOURCE)}`);
		const state = Object.fromEntries(
			items
				.filter((item) => item.kind !== "post")
				.map((item) => [`${item.kind}:${item.sourceId}`, item.target]),
		);

		expect(state).toEqual({
			"term:11": "present",
			"term:12": "missing",
			"byline:alice": "present",
			"byline:bob": "missing",
			"media:21": "present",
			"media:22": "missing",
			"menu:5": "present",
			"menu:6": "missing",
			"menu_item:1": "present",
			"menu_item:2": "missing",
			"comment:100": "present",
			"comment:101": "missing",
		});
		const mediaItem = items.find((item) => item.kind === "media" && item.sourceId === "21");
		expect(mediaItem).toMatchObject({
			sourceUrl: `${SOURCE}/wp-content/uploads/a.jpg`,
			collection: null,
		});
	});

	it("flags the items that already existed in the CMS", async () => {
		await seedPosts();
		const handMade = await handleContentCreate(db, "post", {
			data: { title: "Hand made" },
			slug: "hand-made",
		});
		const handMadeId = handMade.success ? handMade.data.item.id : "";
		await new ContentRepository(db).delete("post", handMadeId);
		await importContent(
			[
				{
					sourceId: 4,
					postType: "post",
					status: "publish",
					slug: "hand-made",
					title: "From WordPress",
					content: [],
					date: new Date("2020-01-01T00:00:00Z"),
				},
			],
			{ postTypeMappings: { post: { collection: "post", enabled: true } }, skipExisting: true },
			{
				db,
				handleContentCreate: (collection: string, body: { data: Record<string, unknown> }) =>
					handleContentCreate(db, collection, body),
			} as unknown as EmDashHandlers,
			{ collections: { post: {} } } as unknown as EmDashManifest,
			undefined,
			undefined,
			registry,
		);
		await db
			.insertInto("_emdash_menus")
			.values({ id: "hand-made-menu", name: "primary", label: "Hand made" })
			.execute();
		await importMenusFromPlugin(
			[{ id: 5, name: "primary", label: "Primary", items: [] }],
			db,
			new Map(),
			registry,
		);

		const items = (await listAll(`source=${encodeURIComponent(SOURCE)}`)).toSorted((a, b) =>
			a.sourceId.localeCompare(b.sourceId),
		);

		expect(
			items.map((item) => [
				item.kind,
				item.sourceId,
				item.targetId === handMadeId,
				item.preexisting,
				item.target,
			]),
		).toEqual([
			["post", "1", false, false, "present"],
			["post", "2", false, false, "trashed"],
			["post", "3", false, false, "missing"],
			["post", "4", true, true, "trashed"],
			["menu", "5", false, true, "present"],
		]);
		expect(items.at(-1)).toMatchObject({ targetId: "hand-made-menu" });
		expect(items.map((item) => item.pending)).toEqual([false, false, false, false, false]);
		await registry.register("menu", "6", GONE, { pending: true });
		const [pendingMenu] = await listAll(`source=${encodeURIComponent(SOURCE)}&kind=menu`).then(
			(menus) => menus.filter((menu) => menu.sourceId === "6"),
		);
		expect(pendingMenu).toMatchObject({ pending: true, preexisting: false, target: "missing" });
		expect(items.at(-2)!.completedAt).not.toBeNull();
	});

	it("pages through the registry with a cursor", async () => {
		for (let index = 0; index < 7; index++) {
			await registry.register("byline", `author-${index}`, GONE, { completed: true });
		}
		await new ImportSourceRepository(db, "https://other.example.com").register(
			"byline",
			"stranger",
			GONE,
		);

		const first = await call(`source=${encodeURIComponent(SOURCE)}&limit=3`);
		expect(first.body.data.items).toHaveLength(3);
		expect(first.body.data.nextCursor).toBeTruthy();

		const items = await listAll(`source=${encodeURIComponent(SOURCE)}&limit=3`);
		expect(items.map((item) => item.sourceId).toSorted()).toEqual(
			Array.from({ length: 7 }, (_, index) => `author-${index}`),
		);
	});

	it("requires an admin, a source and a sane limit", async () => {
		expect((await call(`source=${encodeURIComponent(SOURCE)}`, Role.EDITOR)).status).toBe(403);
		expect((await call("")).status).toBe(400);
		expect((await call(`source=${encodeURIComponent(SOURCE)}&limit=501`)).status).toBe(400);
		expect((await call(`source=${encodeURIComponent(SOURCE)}&kind=page`)).status).toBe(400);
		expect((await call(`source=${encodeURIComponent(SOURCE)}&cursor=nope`)).status).toBe(400);
	});
});
