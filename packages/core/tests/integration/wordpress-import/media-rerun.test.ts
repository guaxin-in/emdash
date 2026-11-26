import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const net = vi.hoisted(() => ({ fetch: vi.fn() }));

vi.mock("#import/ssrf.js", () => ({
	validateExternalUrl: () => {},
	SsrfError: class SsrfError extends Error {},
	ssrfSafeFetch: net.fetch,
}));

import { importMediaWithProgress } from "../../../src/astro/routes/api/import/wordpress/media.js";
import { ImportSourceRepository } from "../../../src/database/repositories/import-source.js";
import { MediaRepository } from "../../../src/database/repositories/media.js";
import type { Database } from "../../../src/database/types.js";
import type { Storage } from "../../../src/storage/types.js";
import { setupTestDatabase, teardownTestDatabase } from "../../utils/test-db.js";

const SOURCE = "https://wp.example.com";

function fakeStorage(): Storage {
	return {
		async upload(o: { key: string }) {
			return { key: o.key, url: `/m/${o.key}`, size: 1 };
		},
	} as unknown as Storage;
}

function fileResponse(text: string): Response {
	return new Response(text, { status: 200, headers: { "content-type": "text/plain" } });
}

function hangUntilAborted(_url: string, init?: RequestInit): Promise<Response> {
	return new Promise((_resolve, reject) => {
		const fallback = setTimeout(() => reject(new Error("request was never aborted")), 2000);
		init?.signal?.addEventListener("abort", () => {
			clearTimeout(fallback);
			reject(init.signal?.reason);
		});
	});
}

describe("WordPress media import rerun", () => {
	let db: Kysely<Database>;

	beforeEach(async () => {
		db = await setupTestDatabase();
		net.fetch.mockReset();
	});

	afterEach(async () => {
		await teardownTestDatabase(db);
	});

	it("does not download an attachment registered by an earlier run", async () => {
		net.fetch.mockImplementation(async () => fileResponse("one"));
		const attachments = [{ id: 7, url: `${SOURCE}/wp-content/uploads/a.txt`, filename: "a.txt" }];

		const first = await importMediaWithProgress(attachments, db, fakeStorage(), () => {}, {
			source: SOURCE,
		});
		expect(first.imported).toHaveLength(1);
		expect(net.fetch).toHaveBeenCalledTimes(1);

		const progress: string[] = [];
		const second = await importMediaWithProgress(
			attachments,
			db,
			fakeStorage(),
			(p) => progress.push(p.status),
			{ source: `${SOURCE}/` },
		);

		expect(net.fetch).toHaveBeenCalledTimes(1);
		expect(second.urlMap).toEqual(first.urlMap);
		expect(second.imported).toEqual([{ ...first.imported[0], reused: true }]);
		expect(progress).toEqual(["skipped"]);
	});

	it("reuses the media of a run that died before registering it", async () => {
		net.fetch.mockImplementation(async () => fileResponse("one"));
		const attachments = [{ id: 7, url: `${SOURCE}/wp-content/uploads/a.txt`, filename: "a.txt" }];
		const register = vi
			.spyOn(ImportSourceRepository.prototype, "register")
			.mockRejectedValueOnce(new Error("Worker died"));

		const first = await importMediaWithProgress(attachments, db, fakeStorage(), () => {}, {
			source: SOURCE,
		});
		expect(first.imported).toHaveLength(0);
		register.mockRestore();
		const second = await importMediaWithProgress(attachments, db, fakeStorage(), () => {}, {
			source: SOURCE,
		});

		const rows = await db.selectFrom("media").select("id").execute();
		expect(rows).toHaveLength(1);
		expect(second.imported).toEqual([expect.objectContaining({ mediaId: rows[0]!.id })]);
		expect((await new ImportSourceRepository(db, SOURCE).get("media", "7"))?.targetId).toBe(
			rows[0]!.id,
		);
	});

	it("reports a registered attachment whose media was deleted in the CMS", async () => {
		net.fetch.mockImplementation(async () => fileResponse("one"));
		const attachments = [{ id: 7, url: `${SOURCE}/wp-content/uploads/a.txt`, filename: "a.txt" }];
		const first = await importMediaWithProgress(attachments, db, fakeStorage(), () => {}, {
			source: SOURCE,
		});
		await new MediaRepository(db).delete(first.imported[0]!.mediaId);

		const second = await importMediaWithProgress(attachments, db, fakeStorage(), () => {}, {
			source: SOURCE,
		});

		expect(net.fetch).toHaveBeenCalledTimes(1);
		expect(second.imported).toEqual([]);
		expect(second.failed).toEqual([]);
		expect(second.deleted).toEqual([{ wpId: 7, originalUrl: attachments[0]!.url }]);
	});

	it("gives up on a download that hangs and continues with the batch", async () => {
		net.fetch
			.mockImplementationOnce(hangUntilAborted)
			.mockImplementationOnce(async () => fileResponse("two"));

		const result = await importMediaWithProgress(
			[
				{ id: 1, url: `${SOURCE}/wp-content/uploads/slow.txt`, filename: "slow.txt" },
				{ id: 2, url: `${SOURCE}/wp-content/uploads/fast.txt`, filename: "fast.txt" },
			],
			db,
			fakeStorage(),
			() => {},
			{ source: SOURCE, timeoutMs: 50 },
		);

		expect(result.failed).toEqual([
			{
				wpId: 1,
				originalUrl: `${SOURCE}/wp-content/uploads/slow.txt`,
				error: "Download timed out",
			},
		]);
		expect(result.imported.map((item) => item.wpId)).toEqual([2]);
	});

	it("leaves an attachment another run is still importing to that run", async () => {
		await new ImportSourceRepository(db, SOURCE).claim("media", "7", "01HCLAIMED");

		const result = await importMediaWithProgress(
			[{ id: 7, url: `${SOURCE}/wp-content/uploads/a.txt`, filename: "a.txt" }],
			db,
			fakeStorage(),
			() => {},
			{ source: SOURCE },
		);

		expect(net.fetch).not.toHaveBeenCalled();
		expect(result.deleted).toBeUndefined();
		expect(result.failed).toEqual([
			{
				wpId: 7,
				originalUrl: `${SOURCE}/wp-content/uploads/a.txt`,
				error: "Being imported by another run",
			},
		]);
		expect(await new ImportSourceRepository(db, SOURCE).get("media", "7")).toMatchObject({
			targetId: "01HCLAIMED",
			pending: true,
		});
	});
});
