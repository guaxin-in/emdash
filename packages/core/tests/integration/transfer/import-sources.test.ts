/**
 * The WordPress import registry travels with a site package, so an import
 * rerun on the restored site recognizes what the origin imported.
 */

import { afterEach, expect, it } from "vitest";

import { handleContentCreate } from "../../../src/api/handlers/content.js";
import {
	importContent,
	type WpPluginImportConfig,
} from "../../../src/astro/routes/api/import/wordpress-plugin/execute.js";
import type { EmDashHandlers, EmDashManifest } from "../../../src/astro/types.js";
import {
	ImportSourceRepository,
	type ImportSourceKind,
} from "../../../src/database/repositories/import-source.js";
import { setI18nConfig } from "../../../src/i18n/config.js";
import {
	describeEachDialect,
	setupForDialect,
	teardownForDialect,
	type DialectTestContext,
} from "../../utils/test-db.js";
import { createMemoryStorage } from "../../utils/transfer/memory-storage.js";
import { buildOriginSite } from "../../utils/transfer/origin-site.js";
import { exportOrigin, importPackage, phase, seedTarget, TARGET_BOB } from "./pipeline.js";

const SOURCE = "https://wp.example.com";

describeEachDialect("WordPress import registry in a site transfer", (dialect) => {
	let source: DialectTestContext | undefined;
	let target: DialectTestContext | undefined;

	afterEach(async () => {
		setI18nConfig(null);
		await teardownForDialect(source);
		await teardownForDialect(target);
	});

	it(
		"carries the registry so a rerun on the target recognizes imported items",
		{
			timeout: 600_000,
		},
		async () => {
			source = await setupForDialect(dialect);
			target = await setupForDialect(dialect);
			const originStorage = createMemoryStorage();
			const site = await buildOriginSite(source.db, originStorage);
			const { ids } = site;
			const origin = new ImportSourceRepository(source.db, SOURCE);
			const registered: Array<[ImportSourceKind, string, string]> = [
				["post", "1", ids.hello],
				["post", "2", ids.trashedPost],
				["term", "11", ids.newsEn],
				["byline", "alice", ids.aliceEn],
				["media", "21", ids.heroMedia],
				["comment", "31", ids.rootComment],
			];
			for (const [kind, sourceId, targetId] of registered) {
				await origin.register(kind, sourceId, targetId, { completed: true });
			}
			await origin.registerPreexisting("post", "3", ids.hello, { collection: "posts" });
			await origin.register("menu", "4", ids.hello, { pending: true });
			await seedTarget(target.db);
			setI18nConfig({ defaultLocale: "en", locales: ["en", "fr"] });

			const result = await importPackage(
				target.db,
				createMemoryStorage(),
				await exportOrigin(phase(source.db), originStorage),
				{ principalMappings: { [site.ids.alice]: null, [site.ids.bob]: TARGET_BOB } },
			);
			expect(result.operation.errorDetail).toBeNull();
			expect(result.operation.state).toBe("complete");

			const restored = new ImportSourceRepository(target.db, SOURCE);
			for (const [kind, sourceId, targetId] of registered) {
				expect(await restored.get(kind, sourceId)).toMatchObject({
					targetId,
					completed: true,
					preexisting: false,
					pending: false,
				});
			}
			expect(await restored.get("menu", "4")).toMatchObject({ pending: true, completed: false });
			expect(await restored.get("post", "3")).toMatchObject({
				targetId: ids.hello,
				completed: true,
				preexisting: true,
			});

			const emdash = {
				db: target.db,
				handleContentCreate: (collection: string, body: { data: Record<string, unknown> }) =>
					handleContentCreate(target!.db, collection, body),
			} as unknown as EmDashHandlers;
			const config: WpPluginImportConfig = {
				postTypeMappings: { post: { collection: "posts", enabled: true } },
				skipExisting: true,
			};
			const item = (sourceId: number, slug: string) => ({
				sourceId,
				postType: "post",
				status: "publish" as const,
				slug,
				title: slug,
				content: [],
				date: new Date("2026-01-01T00:00:00Z"),
				locale: "en",
			});
			const rerun = await importContent(
				[item(1, "hello-world"), item(2, "old-news")],
				config,
				emdash,
				{ collections: { posts: {} } } as unknown as EmDashManifest,
				undefined,
				undefined,
				restored,
			);

			expect(rerun.result).toMatchObject({ imported: 0, skipped: 2, errors: [] });
			expect(rerun.result.skippedPreexisting).toBeUndefined();
			expect(rerun.result.skippedTrashed?.map((skipped) => skipped.sourceId)).toEqual(["2"]);
			expect(rerun.contentIdMap.get(1)).toBe(ids.hello);
		},
	);
});
