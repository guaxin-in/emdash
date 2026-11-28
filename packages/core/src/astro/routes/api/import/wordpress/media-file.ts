/**
 * WordPress media file import endpoint
 *
 * POST /_emdash/api/import/wordpress/media-file
 *
 * Stores one media file the importer already downloaded and converted, sent
 * as multipart form data. The import registry keeps it to one media per
 * source file across runs and between concurrent runs.
 */

import * as path from "node:path";

import type { APIRoute } from "astro";
import mime from "mime/lite";
import { ulid } from "ulidx";

import { requirePerm } from "#api/authorize.js";
import { apiError, apiSuccess, handleError } from "#api/error.js";
import { endImportWrite, importReplacingResponse } from "#api/import-write.js";
import { DEFAULT_MAX_UPLOAD_SIZE, formatFileSize, wpMediaFileFields } from "#api/schemas.js";
import { ImportSourceRepository } from "#db/repositories/import-source.js";
import { MediaRepository } from "#db/repositories/media.js";
import { beginImportWrite } from "#import/activity.js";
import { enrichImageMetadata } from "#media/enrich.js";
import type { EmDashHandlers } from "#types";
import { computeContentHash } from "#utils/hash.js";

export const prerender = false;

export interface ImportedMediaFile {
	/** Base URL of the source site */
	source: string;
	/** Attachment id, or `path:` and the path under uploads for a file outside the library */
	key: string;
	originalUrl: string;
	filename: string;
	mimeType: string;
	bytes: Uint8Array;
	/** Small JPEG or PNG of the image, for the blurhash of formats the placeholder can't decode */
	placeholder?: { bytes: Uint8Array; contentType: string };
}

export type StoredMediaFile =
	| { status: "imported" | "reused"; mediaId: string; newUrl: string }
	| { status: "deleted" };

function fileUrl(storageKey: string): string {
	return `/_emdash/api/media/file/${storageKey}`;
}

function extensionOf(filename: string, mimeType: string): string {
	const fromType = mime.getExtension(mimeType);
	return fromType ? `.${fromType}` : path.extname(filename);
}

async function settled(
	repo: MediaRepository,
	registry: ImportSourceRepository,
	key: string,
	createdId?: string,
): Promise<StoredMediaFile> {
	const record = await registry.get("media", key);
	const media = record ? await repo.findById(record.targetId) : null;
	if (!media) return { status: "deleted" };
	const status = media.id === createdId ? "imported" : "reused";
	return { status, mediaId: media.id, newUrl: fileUrl(media.storageKey) };
}

export async function storeImportedMediaFile(
	db: NonNullable<EmDashHandlers["db"]>,
	storage: NonNullable<EmDashHandlers["storage"]>,
	file: ImportedMediaFile,
): Promise<StoredMediaFile> {
	const repo = new MediaRepository(db);
	const registry = new ImportSourceRepository(db, file.source);

	const record =
		(await registry.get("media", file.key)) ??
		(await registry.claim("media", file.key, ulid(), { sourceUrl: file.originalUrl }));
	if (!record.pending) return settled(repo, registry, file.key);

	const id = record.targetId;
	if (await repo.findById(id)) {
		await registry.settle("media", file.key, id, id);
		return settled(repo, registry, file.key);
	}

	const contentHash = await computeContentHash(file.bytes);
	const same = await repo.findByContentHash(contentHash);
	if (same) {
		await registry.settle("media", file.key, id, same.id);
		return settled(repo, registry, file.key);
	}

	const storageKey = `${ulid()}${extensionOf(file.filename, file.mimeType)}`;
	await repo.createUploadAttempt(id, storageKey);
	await storage.upload({ key: storageKey, body: file.bytes, contentType: file.mimeType });
	const enriched = await enrichImageMetadata(file.bytes, file.mimeType, {
		placeholder: file.placeholder,
	});
	let created = false;
	try {
		await repo.create({
			id,
			filename: file.filename,
			mimeType: file.mimeType,
			size: file.bytes.byteLength,
			storageKey,
			contentHash,
			width: enriched.width,
			height: enriched.height,
			blurhash: enriched.blurhash,
			dominantColor: enriched.dominantColor,
		});
		created = true;
	} catch (error) {
		if (!(await repo.findById(id))) throw error;
	}

	await registry.settle("media", file.key, id, id);
	const final = await registry.get("media", file.key);
	if (created && final?.targetId !== id) {
		const orphan = await repo.deleteWithStorageKey(id);
		if (orphan) await storage.delete(orphan);
	}
	return settled(repo, registry, file.key, created ? id : undefined);
}

const PLACEHOLDER_MAX_BYTES = 256 * 1024;
const FIELDS_MAX_BYTES = 64 * 1024;

class TooLarge extends Error {}

async function uploaded(
	value: FormDataEntryValue | null,
	maxBytes: number,
): Promise<{ bytes: Uint8Array; contentType: string } | undefined> {
	if (!(value instanceof File)) return undefined;
	if (value.size > maxBytes) throw new TooLarge();
	return { bytes: new Uint8Array(await value.arrayBuffer()), contentType: value.type };
}

export const POST: APIRoute = async ({ request, locals }) => {
	const { emdash, user } = locals;

	const denied = requirePerm(user, "import:execute");
	if (denied) return denied;

	if (!emdash?.storage) {
		return apiError("NO_STORAGE", "Storage not configured. Media import requires storage.", 501);
	}
	if (!emdash?.db) {
		return apiError("NO_DB", "Database not initialized", 500);
	}

	const maxUploadSize = emdash.config?.maxUploadSize ?? DEFAULT_MAX_UPLOAD_SIZE;
	if (!Number.isFinite(maxUploadSize) || maxUploadSize <= 0) {
		return apiError("CONFIGURATION_ERROR", "Invalid maxUploadSize configuration", 500);
	}
	const tooLarge = () =>
		apiError(
			"PAYLOAD_TOO_LARGE",
			`File exceeds maximum size of ${formatFileSize(maxUploadSize)}`,
			413,
		);
	const declared = Number(request.headers.get("content-length"));
	if (declared > maxUploadSize + PLACEHOLDER_MAX_BYTES + FIELDS_MAX_BYTES) return tooLarge();

	const write = await beginImportWrite(emdash.db);
	if (!write) return importReplacingResponse();

	try {
		const form = await request.formData();
		const fields = wpMediaFileFields.safeParse(
			Object.fromEntries([...form.entries()].filter(([, value]) => typeof value === "string")),
		);
		if (!fields.success) {
			return apiError("VALIDATION_ERROR", fields.error.issues[0]?.message ?? "Invalid fields", 400);
		}
		const file = await uploaded(form.get("file"), maxUploadSize);
		if (!file) return apiError("VALIDATION_ERROR", "file is required", 400);
		const placeholder = await uploaded(form.get("placeholder"), PLACEHOLDER_MAX_BYTES);

		const result = await storeImportedMediaFile(emdash.db, emdash.storage, {
			source: fields.data.source,
			key: fields.data.key,
			originalUrl: fields.data.url,
			filename: fields.data.filename,
			mimeType: fields.data.type,
			bytes: file.bytes,
			placeholder,
		});
		return apiSuccess({ ...result, originalUrl: fields.data.url });
	} catch (error) {
		if (error instanceof TooLarge) return tooLarge();
		return handleError(error, "Failed to import media file", "IMPORT_ERROR");
	} finally {
		await endImportWrite(write);
	}
};
