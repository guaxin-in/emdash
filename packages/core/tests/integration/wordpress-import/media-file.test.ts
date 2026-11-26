import { Role } from "@emdash-cms/auth";
import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	POST,
	storeImportedMediaFile,
} from "../../../src/astro/routes/api/import/wordpress/media-file.js";
import { ImportSourceRepository } from "../../../src/database/repositories/import-source.js";
import { MediaRepository } from "../../../src/database/repositories/media.js";
import type { Database } from "../../../src/database/types.js";
import type { Storage } from "../../../src/storage/types.js";
import { setupTestDatabase, teardownTestDatabase } from "../../utils/test-db.js";

const SOURCE = "https://wp.example.com";
const WEBP = new Uint8Array(
	Buffer.from("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=", "base64"),
);
const JPEG = new Uint8Array(
	Buffer.from(
		"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAAEAAQDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==",
		"base64",
	),
);

function recordingStorage() {
	const keys: string[] = [];
	const storage = {
		async upload(o: { key: string }) {
			keys.push(o.key);
			return { key: o.key, url: `/m/${o.key}`, size: 1 };
		},
		async delete(key: string) {
			keys.splice(keys.indexOf(key), 1);
		},
	} as unknown as Storage;
	return { storage, keys };
}

function file(key: string, bytes: Uint8Array = WEBP) {
	return {
		source: SOURCE,
		key,
		originalUrl: `${SOURCE}/wp-content/uploads/2020/01/foto.jpg`,
		filename: "foto.webp",
		mimeType: "image/webp",
		bytes,
		placeholder: { bytes: JPEG, contentType: "image/jpeg" },
	};
}

async function mediaCount(db: Kysely<Database>): Promise<number> {
	const row = await db
		.selectFrom("media")
		.select((eb) => eb.fn.countAll<number>().as("n"))
		.executeTakeFirstOrThrow();
	return Number(row.n);
}

describe("WordPress media file import", () => {
	let db: Kysely<Database>;

	beforeEach(async () => {
		db = await setupTestDatabase();
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	it("stores a converted file with its dimensions and a placeholder from the thumbnail", async () => {
		const { storage, keys } = recordingStorage();
		const result = await storeImportedMediaFile(db, storage, file("12"));

		expect(result.status).toBe("imported");
		if (result.status === "deleted") throw new Error("unexpected");
		expect(keys).toHaveLength(1);
		expect(keys[0]).toMatch(/\.webp$/);
		expect(result.newUrl).toBe(`/_emdash/api/media/file/${keys[0]}`);
		const row = await new MediaRepository(db).findById(result.mediaId);
		expect(row).toMatchObject({
			width: 1,
			height: 1,
			mimeType: "image/webp",
			filename: "foto.webp",
		});
		expect(row?.blurhash).toBeTruthy();
		const registered = await new ImportSourceRepository(db, SOURCE).get("media", "12");
		expect(registered).toMatchObject({
			targetId: result.mediaId,
			pending: false,
			completed: true,
		});
	});

	it("does not store a file an earlier run imported", async () => {
		const first = await storeImportedMediaFile(db, recordingStorage().storage, file("12"));
		const { storage, keys } = recordingStorage();
		const second = await storeImportedMediaFile(db, storage, file("12"));

		expect(keys).toEqual([]);
		expect(second).toEqual({ ...first, status: "reused" });
	});

	it("does not bring back a file deleted in the CMS after the import", async () => {
		const first = await storeImportedMediaFile(db, recordingStorage().storage, file("12"));
		if (first.status === "deleted") throw new Error("unexpected");
		await new MediaRepository(db).delete(first.mediaId);

		const { storage, keys } = recordingStorage();
		expect(await storeImportedMediaFile(db, storage, file("12"))).toEqual({ status: "deleted" });
		expect(keys).toEqual([]);
	});

	it("finishes the same media when a run stopped after claiming it", async () => {
		await new ImportSourceRepository(db, SOURCE).register("media", "12", "01HCLAIMED", {
			pending: true,
		});
		const { storage, keys } = recordingStorage();
		const result = await storeImportedMediaFile(db, storage, file("12"));

		expect(result).toMatchObject({ status: "imported", mediaId: "01HCLAIMED" });
		expect(keys).toHaveLength(1);
		expect(await mediaCount(db)).toBe(1);
	});

	it("does not create the media twice when a run stopped before confirming it", async () => {
		const first = await storeImportedMediaFile(db, recordingStorage().storage, file("12"));
		if (first.status === "deleted") throw new Error("unexpected");
		await db
			.updateTable("_emdash_import_sources")
			.set({ pending: 1, completed_at: null })
			.execute();

		const second = await storeImportedMediaFile(db, recordingStorage().storage, file("12"));

		expect(second).toMatchObject({ status: "reused", mediaId: first.mediaId });
		expect(await mediaCount(db)).toBe(1);
		expect(await new ImportSourceRepository(db, SOURCE).get("media", "12")).toMatchObject({
			pending: false,
		});
	});

	it("creates one media when two runs store the same file at once", async () => {
		const results = await Promise.all([
			storeImportedMediaFile(db, recordingStorage().storage, file("12")),
			storeImportedMediaFile(db, recordingStorage().storage, file("12")),
		]);

		expect(await mediaCount(db)).toBe(1);
		expect(new Set(results.map((r) => (r.status === "deleted" ? "" : r.newUrl))).size).toBe(1);
	});

	it("reuses media with the same content under another source key", async () => {
		const first = await storeImportedMediaFile(db, recordingStorage().storage, file("12"));
		const { storage, keys } = recordingStorage();
		const second = await storeImportedMediaFile(db, storage, file("path:2020/01/foto-copia.jpg"));

		expect(keys).toEqual([]);
		if (first.status === "deleted" || second.status === "deleted") throw new Error("unexpected");
		expect(second.status).toBe("reused");
		expect(second.newUrl).toBe(first.newUrl);
		expect(await mediaCount(db)).toBe(1);
		expect(
			await new ImportSourceRepository(db, SOURCE).get("media", "path:2020/01/foto-copia.jpg"),
		).toMatchObject({ targetId: first.mediaId, pending: false });
	});

	it("reports the file as imported by the run that created it, whichever run settled it", async () => {
		const registry = new ImportSourceRepository(db, SOURCE);
		const settle = registry.settle.bind(registry);
		const proto = ImportSourceRepository.prototype;
		const spy = vi
			.spyOn(proto, "settle")
			.mockImplementationOnce(
				async function (this: ImportSourceRepository, kind, key, claimed, target) {
					await settle(kind, key, claimed, target);
					return false;
				},
			);
		const result = await storeImportedMediaFile(db, recordingStorage().storage, file("12"));
		spy.mockRestore();
		expect(result.status).toBe("imported");
	});

	it("does not leave a created media behind when the row is gone", async () => {
		const spy = vi
			.spyOn(ImportSourceRepository.prototype, "settle")
			.mockImplementationOnce(async () => {
				await db.deleteFrom("_emdash_import_sources").execute();
				return false;
			});
		const { storage, keys } = recordingStorage();
		const result = await storeImportedMediaFile(db, storage, file("12"));
		spy.mockRestore();
		expect(result).toEqual({ status: "deleted" });
		expect(await mediaCount(db)).toBe(0);
		expect(keys).toEqual([]);
	});

	it("leaves a row another run already finished as that run left it", async () => {
		const registry = new ImportSourceRepository(db, SOURCE);
		await registry.claim("media", "12", "01HCLAIMED");
		expect(await registry.settle("media", "12", "01HCLAIMED", "01HOTHER")).toBe(true);
		expect(await registry.settle("media", "12", "01HCLAIMED", "01HCLAIMED")).toBe(false);
		expect(await registry.get("media", "12")).toMatchObject({
			targetId: "01HOTHER",
			pending: false,
		});
	});

	it("records the upload so an object left by a failed run is swept", async () => {
		const create = vi
			.spyOn(MediaRepository.prototype, "create")
			.mockRejectedValueOnce(new Error("database went away"));
		const { storage, keys } = recordingStorage();

		await expect(storeImportedMediaFile(db, storage, file("12"))).rejects.toThrow();
		create.mockRestore();

		expect(await new MediaRepository(db).findUploadAttemptsForCleanup(-60_000)).toEqual(keys);
	});

	describe("POST /_emdash/api/import/wordpress/media-file", () => {
		function form(fields: Record<string, string>, withFile = true): FormData {
			const body = new FormData();
			for (const [name, value] of Object.entries(fields)) body.set(name, value);
			if (withFile) {
				body.set("file", new File([WEBP], "foto.webp", { type: "image/webp" }));
				body.set("placeholder", new File([JPEG], "thumb.jpg", { type: "image/jpeg" }));
			}
			return body;
		}

		const fields = {
			source: SOURCE,
			key: "12",
			url: `${SOURCE}/wp-content/uploads/2020/01/foto.jpg`,
			filename: "foto.webp",
			type: "image/webp",
		};

		async function call(body: FormData, role: number = Role.ADMIN, maxUploadSize?: number) {
			const request = new Request("http://localhost/_emdash/api/import/wordpress/media-file", {
				method: "POST",
				body,
			});
			const response = await POST({
				request,
				locals: {
					emdash: { db, storage: recordingStorage().storage, config: { maxUploadSize } },
					user: { id: "admin", role },
				},
			} as unknown as Parameters<typeof POST>[0]);
			return { status: response.status, body: await response.json() };
		}

		it("stores the uploaded file and answers with its new address", async () => {
			const { status, body } = await call(form(fields));
			expect(status).toBe(200);
			expect(body.data).toMatchObject({ status: "imported", originalUrl: fields.url });
			expect(body.data.newUrl).toMatch(/^\/_emdash\/api\/media\/file\/\w+\.webp$/);
			const row = await new MediaRepository(db).findById(body.data.mediaId);
			expect(row?.blurhash).toBeTruthy();
		});

		it("refuses a request without the file", async () => {
			expect((await call(form(fields, false))).status).toBe(400);
			expect(await mediaCount(db)).toBe(0);
		});

		it("refuses a content type that could reach a header", async () => {
			expect((await call(form({ ...fields, type: "image/webp\r\nX-Evil: 1" }))).status).toBe(400);
			expect(await mediaCount(db)).toBe(0);
		});

		it("refuses a file over the CMS upload limit", async () => {
			expect((await call(form(fields), Role.ADMIN, 10)).status).toBe(413);
			expect(await mediaCount(db)).toBe(0);
		});

		it("refuses an oversized thumbnail", async () => {
			const body = form(fields);
			body.set(
				"placeholder",
				new File([new Uint8Array(300 * 1024)], "t.jpg", { type: "image/jpeg" }),
			);
			expect((await call(body)).status).toBe(413);
			expect(await mediaCount(db)).toBe(0);
		});

		it("refuses a declared body over the limit before reading it", async () => {
			const request = new Request("http://localhost/_emdash/api/import/wordpress/media-file", {
				method: "POST",
				headers: { "content-length": String(10 * 1024 * 1024) },
				body: "x",
			});
			const response = await POST({
				request,
				locals: {
					emdash: { db, storage: recordingStorage().storage, config: { maxUploadSize: 1024 } },
					user: { id: "admin", role: Role.ADMIN },
				},
			} as unknown as Parameters<typeof POST>[0]);
			expect(response.status).toBe(413);
		});

		it("refuses a user who can't import", async () => {
			expect((await call(form(fields), Role.AUTHOR)).status).toBe(403);
			expect(await mediaCount(db)).toBe(0);
		});
	});
});
