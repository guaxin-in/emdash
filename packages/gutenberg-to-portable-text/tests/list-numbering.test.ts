import { describe, expect, it } from "vitest";

import { gutenbergToPortableText } from "../src/index.js";
import type { PortableTextBlock, PortableTextTextBlock } from "../src/types.js";

function numbering(blocks: PortableTextBlock[]) {
	return (blocks as PortableTextTextBlock[]).map(({ listItem, level, listId, listStart }) => ({
		listItem,
		level,
		listId,
		listStart,
	}));
}

describe("ordered list numbering", () => {
	it("keeps the first number of a list block, in every item", () => {
		const content = `<!-- wp:list {"ordered":true,"start":5} -->
<ol start="5"><!-- wp:list-item -->
<li>Five</li>
<!-- /wp:list-item -->

<!-- wp:list-item -->
<li>Six</li>
<!-- /wp:list-item --></ol>
<!-- /wp:list -->`;

		const [five, six] = numbering(gutenbergToPortableText(content));

		expect(five).toMatchObject({ listItem: "number", listStart: 5 });
		expect(five?.listId).toEqual(expect.any(String));
		expect(six).toEqual(five);
	});

	it("keeps the first number of an older list block and of a nested list", () => {
		const content = `<!-- wp:list {"ordered":true} -->
<ol start="3"><li>Three<ol start="7"><li>Seven</li></ol></li><li>Four</li></ol>
<!-- /wp:list -->`;

		const [three, seven, four] = numbering(gutenbergToPortableText(content));

		expect(three).toMatchObject({ level: 1, listStart: 3 });
		expect(seven).toMatchObject({ level: 2, listStart: 7 });
		expect(four).toEqual(three);
		expect(seven?.listId).not.toBe(three?.listId);
	});

	it("keeps the first number of a classic list, each list on its own", () => {
		const blocks = numbering(
			gutenbergToPortableText(
				'<ol start="2"><li>A</li></ol>\n\nText\n\n<ol start="9"><li>B</li></ol>',
			),
		);

		expect(blocks[0]).toMatchObject({ listStart: 2 });
		expect(blocks[2]).toMatchObject({ listStart: 9 });
		expect(blocks[2]?.listId).not.toBe(blocks[0]?.listId);
	});

	it("keeps each ordered list apart, numbered from 1 when it starts at 1, counts down or starts at a number EmDash can't show", () => {
		const blocks = numbering(
			gutenbergToPortableText(
				'<ol><li>A</li></ol>\n\n<ol start="1"><li>B</li></ol>\n\n<ol start="0"><li>C</li></ol>\n\n<ol reversed start="5"><li>D</li></ol>',
			),
		);

		expect(blocks.map(({ listStart }) => listStart)).toEqual([
			undefined,
			undefined,
			undefined,
			undefined,
		]);
		expect(new Set(blocks.map(({ listId }) => listId)).size).toBe(4);
	});

	it("keeps two ordered list blocks in a row apart, and a reversed one numbered from 1", () => {
		const list = (attrs: string, open: string) =>
			`<!-- wp:list ${attrs} -->\n${open}<li>Item</li></ol>\n<!-- /wp:list -->`;
		const blocks = numbering(
			gutenbergToPortableText(
				[
					list('{"ordered":true}', "<ol>"),
					list('{"ordered":true}', "<ol>"),
					list('{"ordered":true,"reversed":true,"start":5}', '<ol reversed start="5">'),
				].join("\n\n"),
			),
		);

		expect(blocks.map(({ listStart }) => listStart)).toEqual([undefined, undefined, undefined]);
		expect(new Set(blocks.map(({ listId }) => listId)).size).toBe(3);
	});

	it("adds nothing to a bullet list", () => {
		expect(numbering(gutenbergToPortableText('<ul start="4"><li>D</li></ul>'))).toEqual([
			{ listItem: "bullet", level: 1, listId: undefined, listStart: undefined },
		]);
	});

	it("reads start and reversed only as attributes of the list, not inside another attribute's value", () => {
		const blocks = numbering(
			gutenbergToPortableText(
				'<ol class="lista reversed" start="4"><li>A</li></ol>\n\n<ol title="x start=9"><li>B</li></ol>\n\n<ol start=" 5"><li>C</li></ol>',
			),
		);

		expect(blocks.map(({ listStart }) => listStart)).toEqual([4, undefined, 5]);
	});
});
