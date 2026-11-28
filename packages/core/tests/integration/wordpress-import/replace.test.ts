import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handleContentCreate } from "../../../src/api/handlers/content.js";
import { BylineRepository } from "../../../src/database/repositories/byline.js";
import { CommentRepository } from "../../../src/database/repositories/comment.js";
import { ContentRepository } from "../../../src/database/repositories/content.js";
import { ImportSourceRepository } from "../../../src/database/repositories/import-source.js";
import { MediaRepository } from "../../../src/database/repositories/media.js";
import { MenuRepository } from "../../../src/database/repositories/menu.js";
import { OptionsRepository } from "../../../src/database/repositories/options.js";
import { RedirectRepository } from "../../../src/database/repositories/redirect.js";
import { RevisionRepository } from "../../../src/database/repositories/revision.js";
import { SeoRepository } from "../../../src/database/repositories/seo.js";
import { TaxonomyRepository } from "../../../src/database/repositories/taxonomy.js";
import { beginImportWrite } from "../../../src/import/activity.js";
import {
	EMPTIED_AFTER_ENTRIES,
	EMPTIED_TABLES,
	previewReplace,
	REPLACING_OPTION,
	replaceStep,
	SITE_LAUNCHED_OPTION,
} from "../../../src/import/replace.js";
import { SchemaRegistry } from "../../../src/schema/registry.js";
import { applySeed } from "../../../src/seed/apply.js";
import { defaultSeed } from "../../../src/seed/default.js";
import { getSiteSettingsWithDb, setSiteSettings } from "../../../src/settings/index.js";
import type { Storage } from "../../../src/storage/types.js";
import { inspectPortableDomain } from "../../../src/transfer/domain.js";
import { TransferOperationRepository } from "../../../src/transfer/ops/operations.js";
import {
	describeEachDialect,
	setupForDialect,
	setupTestDatabaseWithBindLimit,
	teardownForDialect,
	type DialectTestContext,
} from "../../utils/test-db.js";

const SOURCE = "https://wp.example.com/";

/** Tables an emptied site keeps as they are. */
const KEPT_TABLES = [
	"_emdash_404_log",
	"_emdash_api_tokens",
	"_emdash_authorization_codes",
	"_emdash_block_type_versions",
	"_emdash_block_types",
	"_emdash_collections",
	"_emdash_cron_tasks",
	"_emdash_device_codes",
	"_emdash_fields",
	"_emdash_media_upload_attempts",
	"_emdash_media_usage_activation",
	"_emdash_media_usage_cleanup",
	"_emdash_media_usage_cleanup_fence",
	"_emdash_media_usage_collection_deletions",
	"_emdash_media_usage_index_status",
	"_emdash_media_usage_reconciliations",
	"_emdash_migrations",
	"_emdash_migrations_lock",
	"_emdash_oauth_clients",
	"_emdash_oauth_tokens",
	"_emdash_rate_limits",
	"_emdash_redirect_artifacts",
	"_emdash_redirect_generation_artifacts",
	"_emdash_redirect_state",
	"_emdash_redirect_write_lock",
	"_emdash_taxonomy_def_groups",
	"_emdash_taxonomy_defs",
	"_emdash_transfer_approvals",
	"_emdash_transfer_identity_map",
	"_emdash_transfer_media_blobs",
	"_emdash_transfer_operations",
	"_emdash_transfer_package_index",
	"_emdash_transfer_staged_files",
	"_emdash_widget_areas",
	"_emdash_widgets",
	"_plugin_indexes",
	"_plugin_state",
	"_plugin_storage",
	"allowed_domains",
	"audit_logs",
	"auth_challenges",
	"auth_tokens",
	"credentials",
	"oauth_accounts",
	"options",
	"users",
];

/** Emptied outside the two lists: media page by page, redirects through their lock, user sections only. */
const EMPTIED_ELSEWHERE = ["media", "_emdash_redirects", "_emdash_sections"];

function memoryStorage(keys: Set<string>, failing = new Set<string>()): Storage {
	return {
		delete: async (key: string) => {
			if (failing.has(key)) throw new Error("storage down");
			keys.delete(key);
		},
	} as unknown as Storage;
}

describeEachDialect("emptying a site for a new import", (dialect) => {
	let ctx: DialectTestContext;

	beforeEach(async () => {
		ctx = await setupForDialect(dialect);
		await applySeed(ctx.db, defaultSeed, { includeContent: false, onConflict: "skip" });
	});

	afterEach(async () => {
		await teardownForDialect(ctx);
	});

	async function post(slug: string): Promise<string> {
		const created = await handleContentCreate(ctx.db, "posts", { data: { title: slug }, slug });
		if (!created.success) throw new Error(created.error.message);
		return created.data.item.id;
	}

	async function media(id: string, storage: Set<string>): Promise<void> {
		await new MediaRepository(ctx.db).create({
			id,
			filename: `${id}.webp`,
			mimeType: "image/webp",
			storageKey: `${id}.webp`,
		});
		storage.add(`${id}.webp`);
	}

	async function fillSite(storage: Set<string>): Promise<void> {
		const registry = new ImportSourceRepository(ctx.db, SOURCE);
		const imported = await post("imported");
		await registry.register("post", "1", imported, { collection: "posts" });
		const mine = await post("mine");
		const trashed = await post("trashed");
		await new ContentRepository(ctx.db).delete("posts", trashed);

		await new RevisionRepository(ctx.db).create({
			collection: "posts",
			entryId: imported,
			data: { title: "imported" },
		});
		await new SeoRepository(ctx.db).upsert("posts", imported, { title: "SEO" });

		const terms = new TaxonomyRepository(ctx.db);
		const term = await terms.create({ name: "category", slug: "news", label: "News" });
		await terms.attachToEntry("posts", imported, term.id);

		const bylines = new BylineRepository(ctx.db);
		const byline = await bylines.create({ slug: "ana", displayName: "Ana", isGuest: true });
		await bylines.setContentBylines("posts", imported, [{ bylineId: byline.id }]);

		const comments = new CommentRepository(ctx.db);
		const comment = await comments.create({
			collection: "posts",
			contentId: imported,
			authorName: "Leitor",
			authorEmail: "leitor@example.com",
			body: "Oi",
		});
		await comments.create({
			collection: "posts",
			contentId: mine,
			parentId: comment.id,
			authorName: "Outro",
			authorEmail: "outro@example.com",
			body: "Resposta",
		});

		const menus = new MenuRepository(ctx.db);
		const menu = await menus.create({ name: "main", label: "Main" });
		await menus.createItem(menu.id, menu.locale, { label: "Home", type: "custom", customUrl: "/" });

		for (let index = 0; index < 120; index++) await media(`m${index}`, storage);
		await registry.register("media", "10", "m0");

		await new RedirectRepository(ctx.db).create({ source: "/old", destination: "/imported" });
		await ctx.db
			.insertInto("_emdash_sections")
			.values({ id: "s", slug: "mine", title: "Mine", content: "[]", source: "user" })
			.execute();
		await ctx.db
			.insertInto("_emdash_sections")
			.values({ id: "t", slug: "hero", title: "Hero", content: "[]", source: "theme" })
			.execute();
	}

	async function emptyAll(storage: Storage): Promise<number> {
		let steps = 0;
		for (
			let step = await replaceStep(ctx.db, storage);
			;
			step = await replaceStep(ctx.db, storage)
		) {
			steps++;
			if (step.done) return steps;
		}
	}

	it("leaves the site as empty as a site import requires, and its files gone", async () => {
		const storage = new Set<string>();
		await fillSite(storage);
		expect((await inspectPortableDomain(ctx.db)).empty).toBe(false);

		expect(await emptyAll(memoryStorage(storage))).toBe(3);

		expect((await inspectPortableDomain(ctx.db)).blockers).toEqual([]);
		expect(storage.size).toBe(0);
		expect(await new OptionsRepository(ctx.db).get(REPLACING_OPTION)).toBeNull();
		const kept = await ctx.db.selectFrom("_emdash_sections").select("slug").execute();
		expect(kept.map(({ slug }) => slug)).toEqual(["hero"]);
		expect(await ctx.db.selectFrom("_emdash_menus").select("id").execute()).toEqual([]);
		expect(await ctx.db.selectFrom("taxonomies").select("id").execute()).toEqual([]);
	});

	it("shows what the site holds, apart from what the import didn't bring", async () => {
		const storage = new Set<string>();
		await fillSite(storage);

		expect(await previewReplace(ctx.db)).toEqual({
			counts: {
				entries: 3,
				media: 120,
				comments: 2,
				terms: 1,
				bylines: 1,
				menus: 1,
				redirects: 1,
				importRecords: 2,
				sections: 1,
				mediaFolders: 0,
				widgetsWithMedia: 0,
				notImported: { entries: 2, media: 119 },
			},
			empty: false,
			replacing: false,
		});

		await replaceStep(ctx.db, memoryStorage(storage));
		expect((await previewReplace(ctx.db)).replacing).toBe(true);
	});

	it("leaves a file the storage failed to delete tracked for the cleanup sweep", async () => {
		const storage = new Set<string>();
		await media("m1", storage);
		await media("m2", storage);

		await emptyAll(memoryStorage(storage, new Set(["m1.webp"])));

		expect([...storage]).toEqual(["m1.webp"]);
		const tracked = await ctx.db
			.selectFrom("_emdash_media_upload_attempts")
			.select(["storage_key", "status"])
			.execute();
		expect(tracked).toEqual([{ storage_key: "m1.webp", status: "cleanup" }]);
	});

	it("refuses a site that went live", async () => {
		const storage = new Set<string>();
		await media("m1", storage);
		await new OptionsRepository(ctx.db).set(SITE_LAUNCHED_OPTION, "2026-11-28T00:00:00Z");

		await expect(replaceStep(ctx.db, memoryStorage(storage))).rejects.toMatchObject({
			refusal: { code: "SITE_LAUNCHED" },
		});
		expect((await previewReplace(ctx.db)).refusal?.code).toBe("SITE_LAUNCHED");
		expect(storage.size).toBe(1);
	});

	it("never runs while an import writes, nor lets an import write while it runs", async () => {
		const write = await beginImportWrite(ctx.db);
		expect(write).not.toBeNull();

		expect((await previewReplace(ctx.db)).refusal?.code).toBe("IMPORT_RUNNING");
		await expect(replaceStep(ctx.db, memoryStorage(new Set()))).rejects.toMatchObject({
			refusal: { code: "IMPORT_RUNNING" },
		});
		expect((await previewReplace(ctx.db)).replacing).toBe(false);

		await write?.end();
		const storage = new Set<string>();
		await media("m1", storage);
		await media("m2", storage);
		await new OptionsRepository(ctx.db).set(REPLACING_OPTION, "2026-11-28T00:00:00Z");

		expect(await beginImportWrite(ctx.db)).toBeNull();
		expect((await emptyAll(memoryStorage(storage))) > 0).toBe(true);
		const after = await beginImportWrite(ctx.db);
		expect(after).not.toBeNull();
		await after?.end();
	});

	it("turns an import write away at the route while the site is being emptied", async () => {
		await new OptionsRepository(ctx.db).set(REPLACING_OPTION, "2026-11-28T00:00:00Z");
		const { POST } = await import("../../../src/astro/routes/api/import/wordpress/prepare.js");

		const response = await POST({
			request: new Request("http://localhost/_emdash/api/import/wordpress/prepare", {
				method: "POST",
				body: JSON.stringify({ postTypes: [] }),
			}),
			locals: { emdash: { db: ctx.db }, user: { id: "u", role: 50 } },
		} as never);

		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({ error: { code: "IMPORT_REPLACING" } });
		const markers = await new OptionsRepository(ctx.db).getByPrefix("emdash:import_activity:");
		expect(markers.size).toBe(0);
	});

	it("ignores the mark of an import request that died long ago", async () => {
		await new OptionsRepository(ctx.db).set(
			"emdash:import_activity:01DEAD",
			new Date(Date.now() - 16 * 60_000).toISOString(),
		);

		expect((await replaceStep(ctx.db, memoryStorage(new Set()))).done).toBe(true);
		const markers = await new OptionsRepository(ctx.db).getByPrefix("emdash:import_activity:");
		expect(markers.size).toBe(0);
	});

	it("calls a site empty when only schema is left, such as a collection made for a post type", async () => {
		await new SchemaRegistry(ctx.db).createCollection({
			slug: "recipes",
			label: "Recipes",
			source: "manual",
		});

		expect((await previewReplace(ctx.db)).empty).toBe(true);

		const created = await handleContentCreate(ctx.db, "recipes", { data: {}, slug: "bolo" });
		expect(created.success).toBe(true);
		const preview = await previewReplace(ctx.db);
		expect(preview.counts.entries).toBe(1);
		expect(preview.counts.notImported.entries).toBe(1);
		expect(preview.empty).toBe(false);
	});

	it("leaves no setting or theme section pointing at media it removed", async () => {
		const storage = new Set<string>();
		await media("logo", storage);
		await setSiteSettings(
			{
				title: "Seu Dog",
				logo: { mediaId: "logo" },
				favicon: { mediaId: "logo" },
				seo: { titleSeparator: " | ", defaultOgImage: { mediaId: "logo" } },
			},
			ctx.db,
		);
		await ctx.db
			.insertInto("_emdash_sections")
			.values({
				id: "t",
				slug: "hero",
				title: "Hero",
				content: "[]",
				source: "theme",
				preview_media_id: "logo",
			})
			.execute();

		await emptyAll(memoryStorage(storage));

		const settings = await getSiteSettingsWithDb(ctx.db);
		expect(settings.title).toBe("Seu Dog");
		expect(settings.logo).toBeUndefined();
		expect(settings.favicon).toBeUndefined();
		expect(settings.seo?.defaultOgImage).toBeUndefined();
		expect(settings.seo?.titleSeparator).toBe(" | ");
		const section = await ctx.db
			.selectFrom("_emdash_sections")
			.select("preview_media_id")
			.executeTakeFirstOrThrow();
		expect(section.preview_media_id).toBeNull();
	});

	it("abandons a site import that failed after writing, and refuses one that still runs", async () => {
		const operations = new TransferOperationRepository(ctx.db);
		const { operation: failed } = await operations.create({ kind: "import", createdBy: "u1" });
		await ctx.db
			.updateTable("_emdash_transfer_operations")
			.set({ state: "failed", mutation_started_at: new Date().toISOString() })
			.where("id", "=", failed.id)
			.execute();

		expect((await replaceStep(ctx.db, memoryStorage(new Set()))).done).toBe(true);
		expect((await operations.require(failed.id)).state).toBe("abandoned");

		const { operation: running } = await operations.create({ kind: "import", createdBy: "u1" });
		await ctx.db
			.updateTable("_emdash_transfer_operations")
			.set({
				state: "running",
				lease_token: "live",
				lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
			})
			.where("id", "=", running.id)
			.execute();

		expect((await previewReplace(ctx.db)).refusal?.code).toBe("TRANSFER_RUNNING");
		await expect(replaceStep(ctx.db, memoryStorage(new Set()))).rejects.toMatchObject({
			refusal: { code: "TRANSFER_RUNNING" },
		});
		const after = await operations.require(running.id);
		expect(after.state).toBe("running");
		expect(after.cancelRequestedAt).toBeNull();
	});

	it("cancels a site import that waits with no worker on it", async () => {
		const operations = new TransferOperationRepository(ctx.db);
		const { operation: planned } = await operations.create({ kind: "import", createdBy: "u1" });
		await ctx.db
			.updateTable("_emdash_transfer_operations")
			.set({ state: "planned" })
			.where("id", "=", planned.id)
			.execute();

		expect((await replaceStep(ctx.db, memoryStorage(new Set()))).done).toBe(true);
		expect((await operations.require(planned.id)).state).toBe("cancelled");
	});

	it("removes media rows that share one file, and the file once", async () => {
		const storage = new Set(["shared.webp"]);
		const repo = new MediaRepository(ctx.db);
		for (const id of ["a", "b"]) {
			await repo.create({
				id,
				filename: "shared.webp",
				mimeType: "image/webp",
				storageKey: "shared.webp",
			});
		}

		await emptyAll(memoryStorage(storage));

		expect(storage.size).toBe(0);
		expect(await ctx.db.selectFrom("media").select("id").execute()).toEqual([]);
	});

	it("doesn't call a site empty while the import registry still lists what it brought", async () => {
		expect((await previewReplace(ctx.db)).empty).toBe(true);

		await new ImportSourceRepository(ctx.db, SOURCE).register("post", "1", "gone", {
			collection: "posts",
		});
		const preview = await previewReplace(ctx.db);
		expect(preview.counts.entries).toBe(0);
		expect(preview.empty).toBe(false);

		await emptyAll(memoryStorage(new Set()));
		expect((await previewReplace(ctx.db)).empty).toBe(true);
	});

	it("puts every table of the schema either among the emptied or the kept ones", async () => {
		const tables =
			dialect === "postgres"
				? await sql<{ name: string }>`
						SELECT table_name AS name FROM information_schema.tables
						WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
					`.execute(ctx.db)
				: await sql<{ name: string }>`
						SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'
					`.execute(ctx.db);
		const known = new Set<string>([
			...EMPTIED_TABLES,
			...EMPTIED_AFTER_ENTRIES,
			...EMPTIED_ELSEWHERE,
			...KEPT_TABLES,
		]);
		const unknown = tables.rows
			.map(({ name }) => name)
			.filter((name) => !name.startsWith("ec_") && !name.startsWith("sqlite_"))
			.filter((name) => !/_fts(_|$)/.test(name))
			.filter((name) => !known.has(name));

		expect(unknown).toEqual([]);
	});
});

describe("emptying needs storage", () => {
	it("is checked by the route before anything is read", async () => {
		const { POST } = await import("../../../src/astro/routes/api/import/wordpress/replace.js");
		const response = await POST({
			request: new Request("http://localhost/_emdash/api/import/wordpress/replace", {
				method: "POST",
				body: "{}",
			}),
			locals: { emdash: { db: {} }, user: { id: "u", role: 50 } },
		} as never);

		expect(response.status).toBe(501);
	});
});

describe("emptying a site on D1", () => {
	it("removes a page of media within the parameters D1 binds in one statement", async () => {
		const { db, enforceLimit } = await setupTestDatabaseWithBindLimit();
		try {
			await applySeed(db, defaultSeed, { includeContent: false, onConflict: "skip" });
			const storage = new Set<string>();
			for (let index = 0; index < 120; index++) {
				await new MediaRepository(db).create({
					id: `m${index}`,
					filename: `m${index}.webp`,
					mimeType: "image/webp",
					storageKey: `m${index}.webp`,
				});
				storage.add(`m${index}.webp`);
			}
			enforceLimit();

			for (let step = await replaceStep(db, memoryStorage(storage)); !step.done;) {
				step = await replaceStep(db, memoryStorage(storage));
			}

			expect(storage.size).toBe(0);
			expect(await db.selectFrom("media").select("id").execute()).toEqual([]);
		} finally {
			await db.destroy();
		}
	});
});
