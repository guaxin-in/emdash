import { afterEach, describe, expect, it, vi } from "vitest";

import { importWxrMediaBatched } from "../../src/lib/api/import.js";

describe("importWxrMediaBatched", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("sends the WordPress site with every batch so the server can reuse earlier imports", async () => {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () =>
				Response.json({ success: true, data: { imported: [], failed: [], urlMap: {} } }),
			);
		const attachments = Array.from({ length: 6 }, (_, index) => ({
			id: index + 1,
			url: `https://wp.example.com/wp-content/uploads/${index}.jpg`,
		}));

		await importWxrMediaBatched(attachments, undefined, "https://wp.example.com");

		const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init?.body as string));
		expect(bodies.map((body) => body.source)).toEqual([
			"https://wp.example.com",
			"https://wp.example.com",
		]);
	});
});
