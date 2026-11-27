import { describe, expect, it } from "vitest";

import { gutenbergToPortableText, shortcodeAttachmentNeeds } from "../src/index.js";
import type {
	PortableTextBlock,
	PortableTextEmbedBlock,
	PortableTextGalleryBlock,
	PortableTextTextBlock,
	WordPressAttachments,
} from "../src/types.js";

const uploads = "https://wp.example/wp-content/uploads/2026/11";

const attachments: WordPressAttachments = {
	post: 7,
	media: {
		"4": {
			url: `${uploads}/a.png`,
			parent: 7,
			mediaType: "image",
			alt: "Alt a",
			caption: "Legenda <em>a</em> & co",
			title: "Zeta",
			date: "2026-11-03T10:00:00",
		},
		"5": {
			url: `${uploads}/b.png`,
			parent: 7,
			mediaType: "image",
			alt: "Alt b",
			caption: "",
			title: "Alfa",
			date: "2026-11-01T10:00:00",
		},
		"6": {
			url: `${uploads}/c.png`,
			parent: 7,
			mediaType: "image",
			alt: "",
			caption: "Legenda c",
			title: "Meio",
			date: "2026-11-02T10:00:00",
		},
		"8": { url: `${uploads}/song.mp3`, parent: 7, mediaType: "file", mimeType: "audio/mpeg" },
		"9": { url: `${uploads}/clip.mp4`, parent: 7, mediaType: "file", mimeType: "video/mp4" },
		"20": { url: `${uploads}/other.png`, parent: 12, mediaType: "image", alt: "Other" },
	},
};

function summary(blocks: PortableTextBlock[]): string[] {
	return blocks.map((block) => {
		switch (block._type) {
			case "block":
				return `text: ${(block as PortableTextTextBlock).children.map((span) => span.text).join("")}`;
			case "gallery":
				return `gallery ${(block as PortableTextGalleryBlock).images
					.map((image) => image.asset.url?.split("/").at(-1))
					.join(",")}`;
			case "embed": {
				const embed = block as PortableTextEmbedBlock;
				return `embed ${embed.provider} ${embed.url}`;
			}
			default:
				return block._type;
		}
	});
}

function classic(content: string, withAttachments = true): string[] {
	return summary(gutenbergToPortableText(content, withAttachments ? { attachments } : {}));
}

describe("[gallery]", () => {
	it("becomes a gallery of the listed images, with each attachment's alt and caption", () => {
		const blocks = gutenbergToPortableText('Intro\n\n[gallery ids="6,4"]', { attachments });

		expect(summary(blocks)).toEqual(["text: Intro", "gallery c.png,a.png"]);
		const gallery = blocks[1] as PortableTextGalleryBlock;
		expect(gallery.columns).toBe(3);
		expect(gallery.images.map(({ asset, alt, caption }) => ({ asset, alt, caption }))).toEqual([
			{
				asset: { _type: "reference", _ref: `${uploads}/c.png`, url: `${uploads}/c.png` },
				alt: "",
				caption: "Legenda c",
			},
			{
				asset: { _type: "reference", _ref: `${uploads}/a.png`, url: `${uploads}/a.png` },
				alt: "Alt a",
				caption: "Legenda a & co",
			},
		]);
		expect(new Set(gallery.images.map((image) => image._key)).size).toBe(2);
	});

	it("keeps the columns it asks for", () => {
		const [gallery] = gutenbergToPortableText('[gallery ids="4" columns="2"]', { attachments });

		expect((gallery as PortableTextGalleryBlock).columns).toBe(2);
	});

	it("leaves out an ID that isn't an image attachment", () => {
		expect(classic('[gallery ids="99,8,5"]')).toEqual(["gallery b.png"]);
	});

	it("shows nothing when none of its images is left", () => {
		expect(classic('A\n\n[gallery ids="99"]\n\nB')).toEqual(["text: A", "text: B"]);
	});

	it("shows the post's own images in ID order when it lists none", () => {
		expect(classic("[gallery]")).toEqual(["gallery a.png,b.png,c.png"]);
	});

	it("shows another post's images with id", () => {
		expect(classic('[gallery id="12"]')).toEqual(["gallery other.png"]);
	});

	it("reads include like ids, and lets ids win over it", () => {
		expect(classic('[gallery include="5,4"]')).toEqual(["gallery a.png,b.png"]);
		expect(classic('[gallery ids="6" include="5,4"]')).toEqual(["gallery c.png"]);
	});

	it("leaves out exclude only from the post's own images", () => {
		expect(classic('[gallery exclude="5"]')).toEqual(["gallery a.png,c.png"]);
		expect(classic('[gallery ids="5,6" exclude="5"]')).toEqual(["gallery b.png,c.png"]);
	});

	it("orders as WordPress does", () => {
		expect(classic('[gallery ids="6,4,5" orderby="title"]')).toEqual(["gallery b.png,c.png,a.png"]);
		expect(classic('[gallery ids="6,4,5" orderby="date" order="DESC"]')).toEqual([
			"gallery a.png,c.png,b.png",
		]);
		expect(classic('[gallery ids="6,4,5" orderby="ID"]')).toEqual(["gallery a.png,b.png,c.png"]);
		expect(classic('[gallery order="DESC"]')).toEqual(["gallery c.png,b.png,a.png"]);
		expect(classic('[gallery ids="6,4,5" order="DESC"]')).toEqual(["gallery c.png,a.png,b.png"]);
	});

	it("stays as text when escaped", () => {
		expect(classic('[[gallery ids="4"]]')).toEqual(['text: [gallery ids="4"]']);
	});

	it("is expanded inside a preformatted block, as WordPress does", () => {
		expect(classic('<pre>before\n[gallery ids="5"]</pre>')).toEqual(["code", "gallery b.png"]);
	});

	it("isn't expanded inside an HTML comment", () => {
		expect(classic('<!-- [gallery ids="5"] -->\n\nAfter')).toEqual(["text: After"]);
	});

	it("stays as today without the attachments", () => {
		expect(classic('[gallery ids="6,4"]', false)).toEqual(['text: [gallery ids="6,4"]']);
	});

	it("becomes a gallery in a shortcode block, a paragraph block and classic HTML of a block post", () => {
		const content = [
			'<!-- wp:shortcode -->\n[gallery ids="4"]\n<!-- /wp:shortcode -->',
			'<!-- wp:paragraph -->\n<p>See [gallery ids="5"]</p>\n<!-- /wp:paragraph -->',
			'<p>Loose</p>\n[gallery ids="6"]',
			"<!-- wp:paragraph -->\n<p>End</p>\n<!-- /wp:paragraph -->",
		].join("\n\n");

		expect(classic(content)).toEqual([
			"gallery a.png",
			"text: See",
			"gallery b.png",
			"text: Loose",
			"gallery c.png",
			"text: End",
		]);
	});

	it("shows what WordPress shows for a shortcode block with no gallery or a link", () => {
		const none: WordPressAttachments = { post: 7, media: {} };
		const empty = "<!-- wp:shortcode -->\n[gallery]\n<!-- /wp:shortcode -->";
		const link =
			"<!-- wp:shortcode -->\n[embed]https://example.com/page[/embed]\n<!-- /wp:shortcode -->";

		expect(gutenbergToPortableText(empty, { attachments: none })).toEqual([]);
		expect(classic(link)).toEqual(["text: https://example.com/page"]);
	});

	it("keeps a shortcode block that holds anything else as HTML", () => {
		const content =
			'<!-- wp:shortcode -->\n[gallery ids="4"] [contact-form]\n<!-- /wp:shortcode -->';

		expect(classic(content)).toEqual(["htmlBlock"]);
	});
});

describe("[audio] and [video]", () => {
	it("become an audio or video block with their file", () => {
		expect(
			classic(
				`[audio src="${uploads}/x.mp3"]\n\n[audio ogg="${uploads}/x.ogg" mp3="${uploads}/x.mp3"]\n\n[video mp4="${uploads}/v.mp4"]`,
				false,
			),
		).toEqual([
			`embed audio ${uploads}/x.mp3`,
			`embed audio ${uploads}/x.mp3`,
			`embed video ${uploads}/v.mp4`,
		]);
	});

	it("unescape a gallery even when the post's attachments weren't read", () => {
		expect(classic('Use [[gallery ids="4"]] aqui', false)).toEqual([
			'text: Use [gallery ids="4"] aqui',
		]);
	});

	it("show no gallery for ids that name no attachment, as WordPress does", () => {
		const own: WordPressAttachments = {
			post: 7,
			media: { "20": { url: "https://seu.dog/a.png", parent: 7, mimeType: "image/png" } },
		};
		expect(gutenbergToPortableText('[gallery ids="abc"]', { attachments: own })).toEqual([]);
		expect(shortcodeAttachmentNeeds('[gallery ids="abc"]', 7)).toEqual({ ids: [], parents: [] });
	});

	it("read an address with an encoded ampersand as WordPress does", () => {
		expect(classic('[video src="https://www.youtube.com/watch?v=abc&amp;t=5"]', false)).toEqual([
			"embed youtube https://www.youtube.com/watch?v=abc&t=5",
		]);
		expect(classic("[embed]https://www.youtube.com/watch?v=abc&#038;t=5[/embed]", false)).toEqual([
			"embed youtube https://www.youtube.com/watch?v=abc&t=5",
		]);
	});

	it("become a link when the file type doesn't play", () => {
		expect(classic(`[audio src="${uploads}/x.txt"]`, false)).toEqual([`text: ${uploads}/x.txt`]);
	});

	it("play a YouTube or Vimeo address in a video", () => {
		expect(classic('[video src="https://www.youtube.com/watch?v=abc"]', false)).toEqual([
			"embed youtube https://www.youtube.com/watch?v=abc",
		]);
	});

	it("play the post's first attached file when they name none", () => {
		expect(classic("[audio]\n\n[video]")).toEqual([
			`embed audio ${uploads}/song.mp3`,
			`embed video ${uploads}/clip.mp4`,
		]);
	});

	it("show nothing when they name no file and the post has none attached", () => {
		const none: WordPressAttachments = { post: 7, media: {} };

		expect(summary(gutenbergToPortableText("A\n\n[audio]", { attachments: none }))).toEqual([
			"text: A",
		]);
	});

	it("stay as text without a file or the attachments", () => {
		expect(classic("[audio]", false)).toEqual(["text: [audio]"]);
	});
});

describe("[playlist]", () => {
	const tracks: WordPressAttachments = {
		post: 7,
		media: {
			"8": {
				url: `${uploads}/b.mp3`,
				parent: 7,
				mediaType: "file",
				mimeType: "audio/mpeg",
				title: "Faixa &amp; B",
			},
			"3": {
				url: `${uploads}/a.mp3`,
				parent: 7,
				mediaType: "file",
				mimeType: "audio/mpeg",
				title: "Faixa A",
			},
			"9": {
				url: `${uploads}/clip.mp4`,
				parent: 7,
				mediaType: "file",
				mimeType: "video/mp4",
				title: "Clipe",
			},
			"30": { url: `${uploads}/other.mp3`, parent: 12, mediaType: "file", mimeType: "audio/mpeg" },
		},
	};

	function players(content: string, given: WordPressAttachments = tracks) {
		return gutenbergToPortableText(content, { attachments: given }).map((block) => {
			const embed = block as PortableTextEmbedBlock;
			return `${embed.provider} ${embed.url.split("/").at(-1)} ${embed.caption ?? ""}`.trim();
		});
	}

	it("becomes one player per track of the post, with the track's title as caption", () => {
		expect(players("[playlist]")).toEqual(["audio a.mp3 Faixa A", "audio b.mp3 Faixa & B"]);
	});

	it("plays the listed tracks in their order, and only files of its type", () => {
		expect(players('[playlist ids="8,9,3"]')).toEqual([
			"audio b.mp3 Faixa & B",
			"audio a.mp3 Faixa A",
		]);
		expect(players('[playlist type="video" ids="8,9"]')).toEqual(["video clip.mp4 Clipe"]);
		expect(players('[playlist type="anything"]')).toEqual(["video clip.mp4 Clipe"]);
	});

	it("orders, leaves out and reads another post as WordPress does", () => {
		expect(players('[playlist order="DESC"]')).toEqual([
			"audio b.mp3 Faixa & B",
			"audio a.mp3 Faixa A",
		]);
		expect(players('[playlist exclude="3"]')).toEqual(["audio b.mp3 Faixa & B"]);
		expect(players('[playlist id="12"]')).toEqual(["audio other.mp3"]);
	});

	it("shows nothing without tracks, and stays as text without the attachments", () => {
		expect(
			summary(
				gutenbergToPortableText('A\n\n[playlist type="video" id="12"]', { attachments: tracks }),
			),
		).toEqual(["text: A"]);
		expect(classic("[playlist]", false)).toEqual(["text: [playlist]"]);
		expect(shortcodeAttachmentNeeds('[playlist ids="8"] [playlist]', 7)).toEqual({
			ids: [8],
			parents: [7],
		});
	});
});

describe("[embed]", () => {
	it("becomes the embed of the service in place, splitting its paragraph", () => {
		expect(classic("Text [embed]https://www.youtube.com/watch?v=abc[/embed] mid", false)).toEqual([
			"text: Text",
			"embed youtube https://www.youtube.com/watch?v=abc",
			"text: mid",
		]);
	});

	it("becomes a link for a service WordPress doesn't embed", () => {
		const blocks = gutenbergToPortableText("[embed]https://example.com/page[/embed]");

		expect(summary(blocks)).toEqual(["text: https://example.com/page"]);
		expect((blocks[0] as PortableTextTextBlock).markDefs).toEqual([
			expect.objectContaining({ _type: "link", href: "https://example.com/page" }),
		]);
	});

	it("plays a media file address", () => {
		expect(classic(`[embed]${uploads}/v.mp4[/embed]`, false)).toEqual([
			`embed video ${uploads}/v.mp4`,
		]);
	});
});

describe("shortcodeAttachmentNeeds", () => {
	it("names the IDs a gallery lists and the posts whose attachments the shortcodes show", () => {
		const content = [
			'[gallery ids="6,4"]',
			'[gallery include="5" ids=""]',
			"[gallery]",
			'[gallery id="12"]',
			'[[gallery ids="30"]]',
			`[audio src="${uploads}/x.mp3"]`,
			`[video mp4="${uploads}/v.mp4"]`,
			"[video]",
			"[embed]https://www.youtube.com/watch?v=abc[/embed]",
		].join("\n");

		expect(shortcodeAttachmentNeeds(content, 7)).toEqual({ ids: [6, 4, 5], parents: [7, 12] });
	});

	it("needs nothing for a post without media shortcodes", () => {
		expect(shortcodeAttachmentNeeds("<p>[contact-form] text</p>", 7)).toEqual({
			ids: [],
			parents: [],
		});
	});
});

describe("a media placeholder written in the post itself", () => {
	it("is dropped when what it carries isn't media the converter wrote", () => {
		const placeholder = (json: string) =>
			`<p>Antes</p><wp-shortcode-media data-media="${json.replaceAll('"', "&quot;")}"></wp-shortcode-media>`;

		for (const json of [
			'{"kind":"gallery"}',
			'{"kind":"gallery","columns":3,"images":[{"url":1}]}',
			'{"kind":"video"}',
			'{"kind":"script","url":"x"}',
			'{"kind":"embed","url":"javascript:alert(1)"}',
			'{"kind":"gallery","columns":1,"images":[{"url":"data:x","alt":""}]}',
			"[]",
		]) {
			expect(() => classic(placeholder(json)), json).not.toThrow();
			expect(
				classic(placeholder(json)).filter((line) => line !== "text: Antes"),
				json,
			).toEqual([]);
		}
	});
});

describe("a media shortcode with a relative address", () => {
	it("still becomes its block", () => {
		expect(classic('[audio src="/wp-content/uploads/2020/ep1.mp3"]')).toEqual([
			"embed audio /wp-content/uploads/2020/ep1.mp3",
		]);
		expect(classic('[video src="//cdn.example.com/v.mp4"]')).toEqual([
			"embed video //cdn.example.com/v.mp4",
		]);
	});
});
