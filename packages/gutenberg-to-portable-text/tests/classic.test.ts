import { describe, expect, it } from "vitest";

import { wpautop } from "../src/classic.js";
import { gutenbergToPortableText, htmlToPortableText } from "../src/index.js";
import type {
	PortableTextBlock,
	PortableTextEmbedBlock,
	PortableTextImageBlock,
	PortableTextTextBlock,
} from "../src/types.js";

function summary(blocks: PortableTextBlock[]): string[] {
	return blocks.map((block) => {
		switch (block._type) {
			case "block": {
				const text = (block as PortableTextTextBlock).children.map((span) => span.text).join("");
				return `${block.style}: ${text}`;
			}
			case "image": {
				const image = block as PortableTextImageBlock;
				return `image ${image.asset.url}${image.caption ? ` | ${image.caption}` : ""}`;
			}
			case "embed": {
				const embed = block as PortableTextEmbedBlock;
				return `embed ${embed.provider} ${embed.url}`;
			}
			default:
				return block._type;
		}
	});
}

describe("wpautop", () => {
	it("splits paragraphs at blank lines and breaks single newlines", () => {
		expect(wpautop("One\n\nTwo\nlines")).toBe("<p>One</p>\n<p>Two<br />\nlines</p>\n");
	});

	it("leaves block elements outside paragraphs", () => {
		expect(wpautop("Intro\n<h2>Title</h2>\nText")).toBe(
			"<p>Intro</p>\n<h2>Title</h2>\n<p>Text</p>\n",
		);
	});

	it("keeps a pre element as written", () => {
		expect(wpautop("a\n\n<pre>x\n\ny</pre>\n\nb")).toBe("<p>a</p>\n<pre>x\n\ny</pre>\n<p>b</p>\n");
	});

	it("keeps line breaks inside a script", () => {
		expect(wpautop("<script>x\ny</script>")).toBe("<p><script>x\ny</script></p>\n");
	});

	it("doesn't treat a non-breaking space as whitespace", () => {
		expect(wpautop("a \n \nb")).toBe("<p>a <br />\n <br />\nb</p>\n");
	});

	it("keeps a newline inside a tag", () => {
		expect(wpautop('<span title="a\nb">x</span>')).toBe('<p><span title="a\nb">x</span></p>\n');
	});

	it("returns nothing for blank content", () => {
		expect(wpautop(" \n\t")).toBe("");
	});
});

describe("classic editor content", () => {
	it("keeps the paragraphs and line breaks WordPress shows", () => {
		const result = gutenbergToPortableText("First paragraph.\n\nSecond one,\nwith a break.");

		expect(summary(result)).toEqual([
			"normal: First paragraph.",
			"normal: Second one,\nwith a break.",
		]);
	});

	it("passes HTML through htmlToPortableText unchanged", () => {
		const result = htmlToPortableText("First line.\n\nSecond line.");

		expect(summary(result)).toEqual(["normal: First line.\n\nSecond line."]);
	});

	it("turns [caption] into an image with its caption", () => {
		const result = gutenbergToPortableText(
			'Before.\n\n[caption id="attachment_7" align="alignnone" width="600"]<img class="wp-image-7" src="https://example.com/wp-content/uploads/a.jpg" alt="A &amp; B" width="600" height="400" /> Reprodução: Petlove[/caption]\n\nAfter.',
		);

		expect(summary(result)).toEqual([
			"normal: Before.",
			"image https://example.com/wp-content/uploads/a.jpg | Reprodução: Petlove",
			"normal: After.",
		]);
		expect((result[1] as PortableTextImageBlock).alt).toBe("A & B");
	});

	it("reads the caption attribute before the text after the image", () => {
		const result = gutenbergToPortableText(
			'[caption width="10" caption="From the attribute"]<img src="https://example.com/a.jpg" /> ignored[/caption]',
		);

		expect(summary(result)).toEqual(["image https://example.com/a.jpg | From the attribute"]);
	});

	it("shows only the image when [caption] has no width, as WordPress does", () => {
		const result = gutenbergToPortableText(
			'[caption]<img src="https://example.com/a.jpg" /> Lost[/caption]',
		);

		expect(summary(result)).toEqual(["image https://example.com/a.jpg"]);
	});

	it("keeps the link around an image in [caption]", () => {
		const result = gutenbergToPortableText(
			'[caption width="10"]<a href="https://example.com/page/"><img src="https://example.com/a.jpg" /></a> Text[/caption]',
		);

		expect((result[0] as PortableTextImageBlock).link).toBe("https://example.com/page/");
	});

	it("leaves an unclosed [caption] as text", () => {
		const result = gutenbergToPortableText('[caption width="10"]Nothing closes this');

		expect(summary(result)).toEqual(['normal: [caption width="10"]Nothing closes this']);
	});

	it("turns [embedyt] into a YouTube embed", () => {
		const result = gutenbergToPortableText(
			"Before.\n\n[embedyt] https://www.youtube.com/watch?v=HIijaRCr_hE[/embedyt]\n\nAfter.",
		);

		expect(summary(result)).toEqual([
			"normal: Before.",
			"embed youtube https://www.youtube.com/watch?v=HIijaRCr_hE",
			"normal: After.",
		]);
	});

	it("leaves [embedyt] without an address as text", () => {
		const result = gutenbergToPortableText("[embedyt]not a link[/embedyt]");

		expect(summary(result)).toEqual(["normal: [embedyt]not a link[/embedyt]"]);
	});

	it("turns a Giphy iframe into an embed", () => {
		const result = gutenbergToPortableText(
			'Text.\n<iframe src="//giphy.com/embed/3ornk2v68yO67m4Le0" width="480" height="268" frameborder="0"></iframe>\nMore.',
		);

		expect(summary(result)).toEqual([
			"normal: Text.",
			"embed giphy https://giphy.com/embed/3ornk2v68yO67m4Le0",
			"normal: More.",
		]);
	});

	it("reads a lazy-loaded iframe from its real address", () => {
		const result = gutenbergToPortableText(
			'<iframe src="about:blank" data-src="https://player.vimeo.com/video/1"></iframe>',
		);

		expect(summary(result)).toEqual(["embed vimeo https://player.vimeo.com/video/1"]);
	});

	it("keeps an iframe from an unknown provider as an embed with its address", () => {
		const result = gutenbergToPortableText('<iframe src="https://maps.example.com/x"></iframe>');

		expect(summary(result)).toEqual(["embed undefined https://maps.example.com/x"]);
	});

	it("keeps the HTML of an iframe without an address", () => {
		const result = gutenbergToPortableText("<iframe></iframe>");

		expect(result.map((block) => block._type)).toEqual(["htmlBlock"]);
	});

	it("keeps text, image and text in document order", () => {
		const result = gutenbergToPortableText(
			'Before <img src="https://example.com/a.jpg" alt="" /> after.',
		);

		expect(summary(result)).toEqual([
			"normal: Before",
			"image https://example.com/a.jpg",
			"normal: after.",
		]);
	});

	it("keeps a heading with an image as image and heading", () => {
		const result = gutenbergToPortableText(
			'<h3><a href="https://example.com/a.jpg"><img src="https://example.com/a.jpg" alt="" /></a><br><b>Title</b></h3>',
		);

		expect(summary(result)).toEqual(["image https://example.com/a.jpg", "h3: Title"]);
	});

	it("keeps the caption of a [caption] that shares a paragraph with text", () => {
		const result = gutenbergToPortableText(
			'Intro [caption width="300"]<img src="https://example.com/a.jpg" alt="x"> Cap[/caption] after',
		);

		expect(summary(result)).toEqual([
			"normal: Intro",
			"image https://example.com/a.jpg | Cap",
			"normal: after",
		]);
	});

	it("keeps each paragraph of a quote", () => {
		const result = gutenbergToPortableText("<blockquote>First.\n\nSecond.</blockquote>");

		expect(summary(result)).toEqual(["blockquote: First.", "blockquote: Second."]);
	});

	it("keeps each paragraph inside a div", () => {
		const result = gutenbergToPortableText("<div>a\n\nb</div>");

		expect(summary(result)).toEqual(["normal: a", "normal: b"]);
	});

	it("keeps an image inside a list item", () => {
		const result = gutenbergToPortableText(
			'<ul>\n<li><img src="https://example.com/a.jpg"> item</li>\n</ul>',
		);

		expect(summary(result)).toEqual(["image https://example.com/a.jpg", "normal: item"]);
		expect((result[1] as PortableTextTextBlock).listItem).toBe("bullet");
	});

	it("reads a captioned image the same way as one in a paragraph", () => {
		const result = gutenbergToPortableText(
			'<figure><img src="data:image/gif;base64,R0" data-src="//example.com/a.jpg"><figcaption>c</figcaption></figure>',
		);

		expect(summary(result)).toEqual(["image https://example.com/a.jpg | c"]);
	});

	it("keeps the HTML of an iframe on its embed", () => {
		const result = gutenbergToPortableText(
			'<iframe src="https://giphy.com/embed/x" width="480"></iframe>',
		);

		expect((result[0] as PortableTextEmbedBlock).html).toContain('width="480"');
	});

	it("converts classic paragraphs and headings inside a block post as text", () => {
		const result = gutenbergToPortableText(
			'<p><span style="font-weight: 400;">First <b>bold</b></span></p>\n<h2>Title</h2>\n<p>Second\nline <img src="https://example.com/a.jpg"> end<p>Unclosed\n<!-- wp:paragraph -->\n<p>Block</p>\n<!-- /wp:paragraph -->',
		);

		expect(summary(result)).toEqual([
			"normal: First bold",
			"h2: Title",
			"normal: Second line",
			"image https://example.com/a.jpg",
			"normal: end",
			"normal: Unclosed",
			"normal: Block",
		]);
	});

	it.each([
		["a script", "<script>var a=1;</script>"],
		["a style", "<style>.x{color:red}</style>"],
		["a form", '<form action="/x"><input name="q"><button>Go</button></form>'],
		["an audio player", '<audio controls src="a.mp3"></audio>'],
		["a definition list", "<dl><dt>T</dt><dd>D</dd></dl>"],
		["bare text with line breaks", "a<br>b<br />c"],
		["a nested list", "<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>"],
		["a table", '<table><tr><td colspan="2">x</td></tr></table>'],
		["code", "<pre><strong>x</strong> y</pre>"],
		["a comment", "<!-- <p>hidden</p> --><p>shown</p>"],
		["a heading anchor", '<h2 id="s1">Sec</h2>'],
		["a styled paragraph", '<p style="text-align:center">Centered</p>'],
		["a quote", "<blockquote><p>a</p><p>b</p></blockquote>"],
		["a shortcode", '<p>[gallery ids="1,2"]</p>'],
		["an image without an address", '<p>A <img src="data:image/png;base64,AAAA"> B</p>'],
		["a styled inline element", '<p><b style="font-weight:normal;" id="g">Plain</b></p>'],
		["markup in an attribute", '<p><a title="x</p>y" href="https://e.com">L</a></p>'],
		["a quotation", "<p>He said <q>hi</q></p>"],
		["an inline anchor", '<p><a name="top"></a>Anchor</p>'],
	])("keeps classic HTML with %s inside a block post as HTML", (_name, html) => {
		const result = gutenbergToPortableText(
			`${html}\n<!-- wp:paragraph -->\n<p>Block</p>\n<!-- /wp:paragraph -->`,
		);

		expect(result.map((block) => block._type)).toEqual(["htmlBlock", "block"]);
		expect((result[0] as { html: string }).html).toContain(html);
	});

	it("starts a line after a break in classic HTML without a space", () => {
		const result = gutenbergToPortableText(
			"<p>one<br>\ntwo</p>\n<!-- wp:paragraph -->\n<p>Block</p>\n<!-- /wp:paragraph -->",
		);

		expect(summary(result)[0]).toBe("normal: one\ntwo");
	});

	it("keeps an emoji as text in its paragraph", () => {
		const result = gutenbergToPortableText(
			'<!-- wp:paragraph --><p>Hello <img class="emoji" alt="😀" src="https://s.w.org/e.png"> world</p><!-- /wp:paragraph -->',
		);

		expect(summary(result)).toEqual(["normal: Hello 😀 world"]);
	});

	it("doesn't repeat a figure caption in its list item", () => {
		const result = gutenbergToPortableText(
			'<ul><li>Item <figure><img src="https://example.com/a.jpg"><figcaption>Cap</figcaption></figure></li></ul>',
		);

		expect(summary(result)).toEqual(["image https://example.com/a.jpg | Cap", "normal: Item"]);
	});

	it("leaves no empty bullet for a list item with only an image", () => {
		const result = gutenbergToPortableText(
			'<ul><li><img src="https://example.com/a.jpg"></li><li>b</li></ul>',
		);

		expect(summary(result)).toEqual(["image https://example.com/a.jpg", "normal: b"]);
	});

	it("keeps the link of a caption shortcode without a width", () => {
		const result = gutenbergToPortableText(
			'Intro\n\n[caption id="x"]<a href="https://example.com/big.jpg"><img src="https://example.com/s.jpg"></a> Caption[/caption]',
		);

		expect(result[1]).toMatchObject({ _type: "image", link: "https://example.com/big.jpg" });
	});

	it("links an image to its file instead of its attachment page", () => {
		const page = "https://example.com/?attachment_id=7";
		const result = gutenbergToPortableText(
			[
				`<a href="${page}" rel="attachment wp-att-7"><img src="https://example.com/s.jpg"></a>`,
				`[caption id="x"]<a href="${page}" rel="attachment wp-att-7"><img src="https://example.com/c.jpg"></a> Caption[/caption]`,
				`<a href="${page}" rel="attachment"><img src="https://example.com/t.jpg"> Photo</a>`,
				`<a href="${page}" rel="nofollow"><img src="https://example.com/n.jpg"></a>`,
			].join("\n\n"),
		);

		expect(result).toMatchObject([
			{ _type: "image", link: "https://example.com/s.jpg" },
			{ _type: "image", link: "https://example.com/c.jpg" },
			{ _type: "image", link: "https://example.com/t.jpg" },
			{ _type: "block", markDefs: [{ href: "https://example.com/t.jpg" }] },
			{ _type: "image", link: page },
		]);
	});

	it("shows escaped shortcodes as text", () => {
		const result = gutenbergToPortableText(
			'Use [[caption width="3"]<img src="https://example.com/a.jpg"> c[/caption]] and [[embedyt]https://youtu.be/x[/embedyt]]',
		);

		expect(result.map((block) => block._type)).not.toContain("embed");
		expect(summary(result).join(" ")).toContain(
			"[/caption] and [embedyt]https://youtu.be/x[/embedyt]",
		);
	});

	it("keeps the caption of a figure whose iframe stays HTML", () => {
		const result = gutenbergToPortableText(
			'<p>A <figure><iframe src="/local"></iframe><figcaption>Cap</figcaption></figure> b</p>',
		);

		expect(result[1]).toMatchObject({ _type: "htmlBlock" });
		expect((result[1] as { html: string }).html).toContain("<figcaption>Cap</figcaption>");
	});

	it("loads a lazy iframe from its real address", () => {
		const result = gutenbergToPortableText(
			'<p><iframe src="about:blank" data-src="https://maps.google.com/embed?x=1"></iframe></p>',
		);

		expect(result[0]).toMatchObject({ _type: "embed", url: "https://maps.google.com/embed?x=1" });
		expect((result[0] as { html: string }).html).toContain(
			'src="https://maps.google.com/embed?x=1"',
		);
		expect((result[0] as { html: string }).html).not.toContain("about:blank");
	});

	it("keeps a separator with attributes", () => {
		const result = gutenbergToPortableText('a\n\n<hr class="x" />\n\nb');

		expect(result.map((block) => block._type)).toEqual(["block", "break", "block"]);
	});

	it("keeps dollar signs in code as written", () => {
		const result = gutenbergToPortableText("Intro\n\n<pre>echo $$ and $' tail</pre>\n\nAfter");

		expect(result[1]).toMatchObject({ _type: "code", code: "echo $$ and $' tail" });
	});

	it("keeps a list item whole around its image", () => {
		const result = gutenbergToPortableText(
			'<ol>\n<li>One <img src="https://example.com/a.jpg"> two</li>\n<li>Three</li>\n</ol>',
		);

		expect(result.map((block) => block._type)).toEqual(["image", "block", "block"]);
		expect((result[1] as PortableTextTextBlock).listItem).toBe("number");
		expect(summary(result).slice(1)).toEqual(["normal: One  two", "normal: Three"]);
	});

	it("keeps text, image and text in order inside a quote", () => {
		const result = gutenbergToPortableText(
			'<blockquote>Before <img src="https://example.com/a.jpg"> after</blockquote>',
		);

		expect(summary(result)).toEqual([
			"blockquote: Before",
			"image https://example.com/a.jpg",
			"blockquote: after",
		]);
	});

	it("keeps the caption of an embed figure", () => {
		const result = gutenbergToPortableText(
			'<figure><iframe src="https://www.youtube.com/embed/x"></iframe><figcaption>Video cap</figcaption></figure>',
		);

		expect(result).toMatchObject([{ _type: "embed", caption: "Video cap" }]);
	});

	it("keeps a caption with an emoji image as the caption", () => {
		const result = gutenbergToPortableText(
			'<figure><img src="https://example.com/a.jpg"><figcaption>Hi <img class="emoji" src="https://s.w.org/e.svg" alt="😀"></figcaption></figure>',
		);

		expect(summary(result)).toEqual(["image https://example.com/a.jpg | Hi 😀"]);
	});

	it("doesn't link an image to a script address", () => {
		const result = gutenbergToPortableText(
			'<figure><a href="javascript:alert(1)"><img src="https://example.com/a.jpg"></a><figcaption>Cap</figcaption></figure>',
		);

		expect((result[0] as PortableTextImageBlock).link).toBeUndefined();
	});

	it("keeps an iframe that isn't a web page as HTML", () => {
		const result = gutenbergToPortableText(
			'<p>Text <iframe src="javascript:alert(1)"></iframe> more</p>',
		);

		expect(result.map((block) => block._type)).toEqual(["block", "htmlBlock", "block"]);
	});

	it("prefers the lazy-load address over a placeholder file", () => {
		const result = gutenbergToPortableText(
			'<p><img src="/wp-content/plugins/a3-lazy-load/assets/images/lazy_placeholder.gif" data-src="https://example.com/real.jpg"></p>',
		);

		expect(summary(result)).toEqual(["image https://example.com/real.jpg"]);
	});

	it("doesn't read <pre> as a paragraph", () => {
		const result = gutenbergToPortableText("<pre>code\nhere</pre>\n\nText.");

		expect(summary(result)).toEqual(["code", "normal: Text."]);
	});
});

describe("blocks with media inside text", () => {
	it("keeps the image of a paragraph block", () => {
		const result = gutenbergToPortableText(
			'<!-- wp:paragraph -->\n<p><a href="http://example.com/wp-content/uploads/a.jpg"><img class="alignnone wp-image-612" src="http://example.com/wp-content/uploads/a.jpg" alt=""></a></p>\n<!-- /wp:paragraph -->',
		);

		expect(summary(result)).toEqual(["image http://example.com/wp-content/uploads/a.jpg"]);
		expect((result[0] as PortableTextImageBlock).link).toBe(
			"http://example.com/wp-content/uploads/a.jpg",
		);
	});

	it("keeps the image of a heading block and the heading after it", () => {
		const result = gutenbergToPortableText(
			'<!-- wp:heading {"level":3} -->\n<h3><a href="http://example.com/a.jpg"><img src="http://example.com/a.jpg" alt=""></a><br><b>Biggest ears</b></h3>\n<!-- /wp:heading -->',
		);

		expect(summary(result)).toEqual(["image http://example.com/a.jpg", "h3: Biggest ears"]);
		expect((result[1] as PortableTextTextBlock).children[0]?.marks).toEqual(["strong"]);
	});

	it("keeps marks that span the image", () => {
		const result = gutenbergToPortableText(
			'<!-- wp:paragraph -->\n<p><strong>Bold <img src="https://example.com/a.jpg"> still bold</strong></p>\n<!-- /wp:paragraph -->',
		);

		expect(summary(result)).toEqual([
			"normal: Bold",
			"image https://example.com/a.jpg",
			"normal: still bold",
		]);
		expect((result[2] as PortableTextTextBlock).children[0]?.marks).toEqual(["strong"]);
	});

	it("keeps only the links each text run uses", () => {
		const result = gutenbergToPortableText(
			'<!-- wp:paragraph -->\n<p><a href="https://example.com/one">One</a> <img src="https://example.com/a.jpg"> <a href="https://example.com/two">Two</a></p>\n<!-- /wp:paragraph -->',
		);

		const hrefs = (block: PortableTextBlock) =>
			(block as PortableTextTextBlock).markDefs?.map((markDef) => markDef.href);
		expect(hrefs(result[0]!)).toEqual(["https://example.com/one"]);
		expect(hrefs(result[2]!)).toEqual(["https://example.com/two"]);
	});

	it("turns an HTML block holding only an iframe into an embed", () => {
		const result = gutenbergToPortableText(
			'<!-- wp:html -->\n<figure><iframe src="//giphy.com/embed/dl9l6d2GARYYM" width="480" height="269" frameborder="0"></iframe></figure>\n<!-- /wp:html -->',
		);

		expect(summary(result)).toEqual(["embed giphy https://giphy.com/embed/dl9l6d2GARYYM"]);
	});

	it("keeps an HTML block with more than an iframe as HTML", () => {
		const result = gutenbergToPortableText(
			'<!-- wp:html -->\n<div><iframe src="https://giphy.com/embed/x"></iframe><p>Credit</p></div>\n<!-- /wp:html -->',
		);

		expect(result.map((block) => block._type)).toEqual(["htmlBlock"]);
	});
});

describe("image text", () => {
	it("keeps the line breaks and the space between parts of a caption", () => {
		const result = gutenbergToPortableText(
			'<!-- wp:image -->\n<figure class="wp-block-image"><img src="https://example.com/a.jpg" alt=""/><figcaption><em>Reprodução: </em>Twimg<br><br>O <a href="https://example.com/">Poodle</a>   nada.<br></figcaption></figure>\n<!-- /wp:image -->',
		);

		expect((result[0] as PortableTextImageBlock).caption).toBe(
			"Reprodução: Twimg\n\nO Poodle nada.",
		);
	});

	it("decodes entities in the alt text", () => {
		const result = gutenbergToPortableText(
			'<!-- wp:image -->\n<figure class="wp-block-image"><img src="https://example.com/a.jpg" alt="Marley &amp; Eu"/></figure>\n<!-- /wp:image -->',
		);

		expect((result[0] as PortableTextImageBlock).alt).toBe("Marley & Eu");
	});
});
