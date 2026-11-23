import { afterEach, describe, expect, it, vi } from "vitest";

import { rewriteContentUrls } from "../../src/lib/api/import.js";

function response(data: unknown): Response {
	return Response.json({ success: true, data });
}

describe("rewriteContentUrls", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("follows the cursor until the server is done and sums the batches", async () => {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				response({
					updated: 2,
					byCollection: { posts: 2 },
					urlsRewritten: 3,
					errors: [],
					done: false,
					nextCursor: "next",
				}),
			)
			.mockResolvedValueOnce(
				response({
					updated: 1,
					byCollection: { posts: 1 },
					urlsRewritten: 1,
					errors: [{ collection: "posts", id: "x", error: "boom" }],
					done: true,
				}),
			);

		const result = await rewriteContentUrls({ "https://old/a.jpg": "/new/a.jpg" });

		expect(result).toEqual({
			updated: 3,
			byCollection: { posts: 3 },
			urlsRewritten: 4,
			errors: [{ collection: "posts", id: "x", error: "boom" }],
		});
		const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init?.body as string));
		expect(bodies.map((body) => body.cursor)).toEqual([null, "next"]);
	});
});
