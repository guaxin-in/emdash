import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleContentCreate } from "../../../src/api/handlers/content.js";
import {
	importContent,
	type WpPluginImportConfig,
} from "../../../src/astro/routes/api/import/wordpress-plugin/execute.js";
import type { EmDashHandlers, EmDashManifest } from "../../../src/astro/types.js";
import { BylineRepository } from "../../../src/database/repositories/byline.js";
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
		author: "ana",
		authorName: "Ana",
		authorSlug: "ana",
		...overrides,
	};
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function slowEmdash(db: Kysely<Database>, delay = 5) {
	const flight = { now: 0, most: 0, created: 0 };
	const emdash = {
		db,
		handleContentCreate: async (collection: string, body: { data: Record<string, unknown> }) => {
			flight.now++;
			flight.most = Math.max(flight.most, flight.now);
			try {
				await sleep(delay);
				const created = await handleContentCreate(db, collection, body);
				if (created.success) flight.created++;
				return created;
			} finally {
				flight.now--;
			}
		},
	} as unknown as EmDashHandlers;
	return { emdash, flight };
}

async function posts(db: Kysely<Database>) {
	return (
		db
			// eslint-disable-next-line typescript/no-explicit-any -- dynamic ec_ table not in the static schema
			.selectFrom("ec_post" as any)
			.select(["id", "slug", "locale", "translation_group"])
			.orderBy("slug")
			.execute() as Promise<
			Array<{ id: string; slug: string; locale: string; translation_group: string }>
		>
	);
}

describe("WordPress import writes several posts at once", () => {
	let db: Kysely<Database>;
	let registry: ImportSourceRepository;

	beforeEach(async () => {
		db = await setupTestDatabaseWithCollections();
		registry = new ImportSourceRepository(db, SOURCE);
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	it("writes up to six posts at a time and all of them arrive", async () => {
		const { emdash, flight } = slowEmdash(db);
		const items = Array.from({ length: 20 }, (_, index) => item(index + 1));

		const { result } = await importContent(
			items,
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.errors).toEqual([]);
		expect(result.imported).toBe(20);
		expect(flight.most).toBe(6);
		expect(await posts(db)).toHaveLength(20);
	});

	it("gives one author whose posts are written at the same time a single byline", async () => {
		const { emdash } = slowEmdash(db);
		const items = Array.from({ length: 12 }, (_, index) => item(index + 1));

		await importContent(items, config, emdash, manifest, undefined, undefined, registry);

		const bylines = await db.selectFrom("_emdash_bylines").select(["slug"]).execute();
		expect(bylines).toEqual([{ slug: "ana" }]);
	});

	it("never lets two authors whose bylines share a slug take the same one", async () => {
		const { emdash } = slowEmdash(db);
		const anonymous = (login: string) => ({
			author: login,
			authorName: undefined,
			authorSlug: undefined,
		});
		const items = [
			item(1, anonymous("first@example.com")),
			item(2, anonymous("second@example.com")),
			item(3, anonymous("first@example.com")),
			item(4, anonymous("second@example.com")),
		];

		const { result } = await importContent(
			items,
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.errors).toEqual([]);
		const slugs = (await db.selectFrom("_emdash_bylines").select(["slug"]).execute())
			.map((row) => row.slug)
			.toSorted();
		expect(slugs).toEqual(["author", "author-2"]);
	});

	it("links a translation to the first post of its group", async () => {
		const { emdash } = slowEmdash(db);
		const items = [
			item(1, { slug: "hello", locale: "en", translationGroup: "g1" }),
			item(2, { slug: "ola", locale: "pt", translationGroup: "g1" }),
			item(3, { slug: "hola", locale: "es", translationGroup: "g1" }),
		];
		const { result } = await importContent(
			items,
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.errors).toEqual([]);
		const rows = await posts(db);
		expect(rows).toHaveLength(3);
		expect(new Set(rows.map((row) => row.translation_group)).size).toBe(1);
	});

	it("keeps the WordPress slug and skips a second post with the same one, as before", async () => {
		const { emdash } = slowEmdash(db);
		const items = [item(1, { slug: "same" }), item(2, { slug: "same" })];

		const { result } = await importContent(
			items,
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.errors).toEqual([]);
		expect(result.imported).toBe(1);
		expect(result.skippedPreexisting?.map((skipped) => skipped.sourceId)).toEqual(["2"]);
		expect((await posts(db)).map((row) => row.slug)).toEqual(["same"]);
	});

	it("creates one post when two runs import the same item at the same time", async () => {
		const first = slowEmdash(db, 20);
		const second = slowEmdash(db, 20);

		const runs = await Promise.all([
			importContent([item(1)], config, first.emdash, manifest, undefined, undefined, registry),
			importContent([item(1)], config, second.emdash, manifest, undefined, undefined, registry),
		]);

		expect(runs.flatMap(({ result }) => result.errors)).toEqual([]);
		expect(await posts(db)).toHaveLength(1);
	});

	it("steps aside from an item another run claimed and hasn't written yet", async () => {
		const { emdash, flight } = slowEmdash(db);
		const realGet = registry.get.bind(registry);
		registry.get = async (kind, sourceId) => {
			const found = await realGet(kind, sourceId);
			if (kind === "post" && !found) {
				await registry.claim("post", sourceId, "01OTHERRUN0000000000000000", {
					collection: "post",
				});
			}
			return found;
		};

		const { result } = await importContent(
			[item(1)],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.errors).toEqual([]);
		expect(flight.created).toBe(0);
		expect(result.skipped).toBe(1);
	});

	it("reports an item another run found preexisting as preexisting", async () => {
		const { emdash } = slowEmdash(db);
		const realGet = registry.get.bind(registry);
		registry.get = async (kind, sourceId) => {
			const found = await realGet(kind, sourceId);
			if (kind === "post" && !found) {
				await registry.registerPreexisting("post", sourceId, "01PREEXISTING0000000000000", {
					collection: "post",
				});
			}
			return found;
		};

		const { result, contentIdMap } = await importContent(
			[item(1)],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.skippedPreexisting?.map((skipped) => skipped.sourceId)).toEqual(["1"]);
		expect(contentIdMap.size).toBe(0);
	});

	it("keeps posts whose locales only differ in how they're written in one queue", async () => {
		const { emdash } = slowEmdash(db);
		const items = [item(1, { slug: "same" }), item(2, { slug: "same", locale: "en" })];

		const { result } = await importContent(
			items,
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.errors).toEqual([]);
		expect(result.skippedPreexisting?.map((skipped) => skipped.sourceId)).toEqual(["2"]);
	});

	it("uses the post another run created after claiming it, without a second one", async () => {
		const { emdash } = slowEmdash(db);
		const other = await handleContentCreate(db, "post", {
			data: { title: "Post 1" },
			slug: "elsewhere",
			status: "published",
		});
		if (!other.success) throw new Error("setup failed");
		const otherId = (other.data as { item: { id: string } }).item.id;
		const realGet = registry.get.bind(registry);
		registry.get = async (kind, sourceId) => {
			const found = await realGet(kind, sourceId);
			if (kind === "post" && !found) {
				await registry.claim("post", sourceId, otherId, { collection: "post" });
			}
			return found;
		};

		const { result } = await importContent(
			[item(1)],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.errors).toEqual([]);
		expect(result.imported).toBe(0);
		expect((await posts(db)).map((row) => row.id)).toEqual([otherId]);
	});

	it("finishes the byline of a post a run created and didn't finish", async () => {
		const { emdash } = slowEmdash(db);
		const created = await handleContentCreate(db, "post", {
			data: { title: "Post 1" },
			slug: "post-1",
			status: "published",
		});
		if (!created.success) throw new Error("setup failed");
		const id = (created.data as { item: { id: string } }).item.id;
		await registry.register("post", "1", id, { collection: "post", pending: true });

		const { result } = await importContent(
			[item(1)],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.errors).toEqual([]);
		const credits = await new BylineRepository(db).getContentBylines("post", id);
		expect(credits.map((credit) => credit.byline.slug)).toEqual(["ana"]);
		expect((await registry.get("post", "1"))?.pending).toBe(false);
	});

	it("writes the first window of posts before reading the rest of the site", async () => {
		const { emdash, flight } = slowEmdash(db, 1);
		const writtenWhenAsked: number[] = [];
		async function* site() {
			for (let index = 1; index <= 120; index++) {
				if (index === 51 || index === 101) writtenWhenAsked.push(flight.created);
				yield item(index);
			}
		}

		const { result } = await importContent(
			site(),
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.imported).toBe(120);
		expect(writtenWhenAsked).toEqual([50, 100]);
	});

	it("links nothing to a post another run claimed and hasn't written yet", async () => {
		const { emdash } = slowEmdash(db);
		const realGet = registry.get.bind(registry);
		registry.get = async (kind, sourceId) => {
			const found = await realGet(kind, sourceId);
			if (kind === "post" && sourceId === "1" && !found) {
				await registry.claim("post", sourceId, "01OTHERRUN0000000000000000", {
					collection: "post",
				});
			}
			return found;
		};

		const { contentIdMap } = await importContent(
			[item(1, { slug: "hello", locale: "en", translationGroup: "g1" })],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(contentIdMap.size).toBe(0);
	});

	it("never takes a post in another locale for one that has no locale", async () => {
		const { emdash } = slowEmdash(db, 1);
		const fillers = Array.from({ length: 49 }, (_, index) => item(index + 10));
		const items = [
			item(2, { slug: "about", locale: "pt" }),
			...fillers,
			item(1, { slug: "about", locale: undefined }),
		];

		const { result } = await importContent(
			items,
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.errors).toEqual([]);
		expect(result.skippedPreexisting ?? []).toEqual([]);
		expect((await posts(db)).filter((row) => row.slug === "about")).toHaveLength(2);
	});

	it("leaves the byline and schedule of a half-written post the user trashed alone", async () => {
		const { emdash } = slowEmdash(db);
		const created = await handleContentCreate(db, "post", {
			data: { title: "Post 1" },
			slug: "post-1",
			status: "draft",
		});
		if (!created.success) throw new Error("setup failed");
		const id = (created.data as { item: { id: string } }).item.id;
		await db
			// eslint-disable-next-line typescript/no-explicit-any -- dynamic ec_ table not in the static schema
			.updateTable("ec_post" as any)
			.set({ deleted_at: new Date().toISOString() })
			.where("id", "=", id)
			.execute();
		await registry.register("post", "1", id, { collection: "post", pending: true });

		const { result } = await importContent(
			[item(1)],
			config,
			emdash,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.skippedTrashed?.map((skipped) => skipped.sourceId)).toEqual(["1"]);
		expect(await new BylineRepository(db).getContentBylines("post", id)).toEqual([]);
	});

	it("writes the posts it already read when the site stops answering", async () => {
		const { emdash } = slowEmdash(db, 1);
		async function* site() {
			for (let index = 1; index <= 30; index++) yield item(index);
			throw new Error("page 2 failed");
		}

		await expect(
			importContent(site(), config, emdash, manifest, undefined, undefined, registry),
		).rejects.toThrow("page 2 failed");
		expect(await posts(db)).toHaveLength(30);
	});

	it("keeps going when one post fails", async () => {
		const { emdash } = slowEmdash(db);
		const failing = {
			...emdash,
			handleContentCreate: async (
				collection: string,
				body: { slug?: string; data: Record<string, unknown> },
			) =>
				body.slug === "post-3"
					? { success: false, error: { code: "BOOM", message: "boom" } }
					: emdash.handleContentCreate(collection, body as never),
		} as unknown as EmDashHandlers;
		const items = Array.from({ length: 8 }, (_, index) => item(index + 1));

		const { result } = await importContent(
			items,
			config,
			failing,
			manifest,
			undefined,
			undefined,
			registry,
		);

		expect(result.imported).toBe(7);
		expect(result.errors).toEqual([{ title: "Post 3", error: "boom" }]);
	});
});
