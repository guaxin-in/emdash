import type { ImportWrite } from "../import/activity.js";
import { apiError } from "./error.js";

export function importReplacingResponse(): Response {
	return apiError(
		"IMPORT_REPLACING",
		"The site's content is being emptied; import again once that finishes",
		409,
	);
}

export async function endImportWrite(write: ImportWrite): Promise<void> {
	try {
		await write.end();
	} catch (error) {
		console.error("[import] couldn't remove the import activity marker:", error);
	}
}
