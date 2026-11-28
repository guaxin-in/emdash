/**
 * Keeps an import and the emptying of a site from running at the same time.
 *
 * Each import write leaves its own marker while it runs and checks the
 * emptying flag after writing it; emptying sets its flag before looking for
 * markers. Each side writes before it reads, so one always sees the other.
 */

import type { Kysely } from "kysely";
import { ulid } from "ulidx";

import { OptionsRepository } from "../database/repositories/options.js";
import type { Database } from "../database/types.js";

/** Set while content is being emptied, so an import does not resume over half of it. */
export const REPLACING_OPTION = "emdash:import_replacing";

const ACTIVITY_PREFIX = "emdash:import_activity:";

/** Past this age a marker belongs to a request that died before removing it. */
export const IMPORT_RUN_WINDOW_MS = 15 * 60_000;

export interface ImportWrite {
	end(): Promise<void>;
}

/**
 * Mark an import write as running, or return `null`, leaving no mark, while
 * the site's content is being emptied.
 */
export async function beginImportWrite(db: Kysely<Database>): Promise<ImportWrite | null> {
	const options = new OptionsRepository(db);
	const name = `${ACTIVITY_PREFIX}${ulid()}`;
	await options.set(name, new Date().toISOString());
	const end = async () => {
		await options.delete(name);
	};

	if ((await options.get(REPLACING_OPTION)) !== null) {
		await end();
		return null;
	}
	return { end };
}

/** Whether an import write runs now; drops the marks of requests that died. */
export async function importWriteRunning(db: Kysely<Database>): Promise<boolean> {
	const options = new OptionsRepository(db);
	const markers = await options.getByPrefix<string>(ACTIVITY_PREFIX);
	const since = Date.now() - IMPORT_RUN_WINDOW_MS;
	const dead = [...markers].filter(([, startedAt]) => !(Date.parse(startedAt) > since));
	if (dead.length > 0) await options.deleteMany(dead.map(([name]) => name));
	return dead.length < markers.size;
}
