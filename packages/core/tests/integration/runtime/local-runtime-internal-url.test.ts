import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MediaRepository } from "../../../src/database/repositories/media.js";
import type { Database } from "../../../src/database/types.js";
import { createMediaProvider } from "../../../src/media/local-runtime.js";
import { normalizeMediaValue } from "../../../src/media/normalize.js";
import { setupTestDatabase } from "../../utils/test-db.js";

describe("internal media URL with the local provider", () => {
	let db: Kysely<Database>;

	beforeEach(async () => {
		db = await setupTestDatabase();
	});

	afterEach(async () => {
		await db.destroy();
	});

	it("resolves the item when its storage key differs from its id", async () => {
		const item = await new MediaRepository(db).create({
			filename: "photo.webp",
			mimeType: "image/webp",
			storageKey: "01STORAGEKEY.webp",
			width: 1200,
			height: 800,
		});
		const local = createMediaProvider({ db });

		const value = await normalizeMediaValue("/_emdash/api/media/file/01STORAGEKEY.webp", (id) =>
			id === "local" ? local : undefined,
		);

		expect(value).toMatchObject({ provider: "local", id: item.id, width: 1200, height: 800 });
	});

	it("stays external when no item has the storage key", async () => {
		const local = createMediaProvider({ db });

		const value = await normalizeMediaValue("/_emdash/api/media/file/missing.webp", (id) =>
			id === "local" ? local : undefined,
		);

		expect(value).toEqual({
			provider: "external",
			id: "",
			src: "/_emdash/api/media/file/missing.webp",
		});
	});
});
