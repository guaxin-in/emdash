/**
 * WordPress REST API source
 *
 * Probes self-hosted WordPress sites and imports them through the core REST
 * API. With an administrator's application password the import reads the
 * same content the EmDash Exporter plugin serves, through the plugin import
 * flow, so the site needs no plugin and no export file.
 */

import { ssrfSafeFetch, validateExternalUrl } from "../ssrf.js";
import type { ImportSource, SourceProbeResult } from "../types.js";
import { discard } from "./wordpress-core-api.js";
import { wordpressPluginSource } from "./wordpress-plugin.js";

const TRAILING_SLASHES = /\/+$/;
const WP_JSON_SUFFIX = /\/wp-json\/?$/;

/** WordPress REST API discovery response */
interface WpApiDiscovery {
	name?: string;
	description?: string;
	url?: string;
	home?: string;
	gmt_offset?: number;
	timezone_string?: string;
	namespaces?: string[];
	authentication?: Record<string, unknown>;
	routes?: Record<string, unknown>;
}

export const wordpressRestSource: ImportSource = {
	id: "wordpress-rest",
	name: "WordPress Site",
	description: "Connect to a self-hosted WordPress site",
	icon: "globe",
	requiresFile: false,
	canProbe: true,

	async probe(url: string): Promise<SourceProbeResult | null> {
		try {
			const siteUrl = normalizeUrl(url);

			// SSRF protection: validate URL before any outbound requests
			validateExternalUrl(siteUrl);

			// Try to fetch the WP REST API root
			const apiUrl = `${siteUrl}/wp-json/`;
			const response = await ssrfSafeFetch(apiUrl, {
				headers: { Accept: "application/json" },
				signal: AbortSignal.timeout(10000),
			});

			if (!response.ok) discard(response);
			const discovery = response.ok
				? response
				: await ssrfSafeFetch(`${siteUrl}/?rest_route=/`, {
						headers: { Accept: "application/json" },
						signal: AbortSignal.timeout(10000),
					});

			if (!discovery.ok) {
				discard(discovery);
				return null;
			}

			const data: WpApiDiscovery = await discovery.json();

			// Check if this looks like WordPress
			if (!data.namespaces?.includes("wp/v2")) {
				return null;
			}

			// Get content counts (unauthenticated - published only)
			const preview = await getPublicContentCounts(siteUrl);

			// Check for authentication methods
			const hasAppPasswords = !!data.authentication?.["application-passwords"];

			return {
				sourceId: "wordpress-rest",
				confidence: "definite",
				detected: {
					platform: "wordpress",
					siteTitle: data.name,
					siteUrl: data.url || data.home || siteUrl,
				},
				capabilities: {
					publicContent: true,
					privateContent: hasAppPasswords,
					customPostTypes: hasAppPasswords,
					allMeta: false,
					mediaStream: true,
				},
				auth: hasAppPasswords
					? {
							type: "password",
							instructions:
								"Approve an application password for an administrator in WordPress to import everything, including drafts, menus, comments and SEO data.",
						}
					: undefined,
				preview,
				suggestedAction: hasAppPasswords
					? { type: "proceed" }
					: {
							type: "upload",
							instructions:
								"This site doesn't accept application passwords, which WordPress only offers over HTTPS. Export your content from WordPress (Tools → Export) and upload the file here.",
						},
			};
		} catch {
			// Probe failed - not a WordPress site or not accessible
			return null;
		}
	},

	analyze: wordpressPluginSource.analyze,
	fetchContent: wordpressPluginSource.fetchContent,
	fetchMedia: wordpressPluginSource.fetchMedia,
};

/**
 * Normalize a URL for API requests
 */
function normalizeUrl(url: string): string {
	let normalized = url.trim();

	// Add protocol if missing
	if (!normalized.startsWith("http")) {
		normalized = `https://${normalized}`;
	}

	// Remove trailing slash
	normalized = normalized.replace(TRAILING_SLASHES, "");

	// Remove /wp-json if included
	normalized = normalized.replace(WP_JSON_SUFFIX, "");

	return normalized;
}

/**
 * Get public content counts from REST API
 */
async function getPublicContentCounts(
	siteUrl: string,
): Promise<{ posts?: number; pages?: number; media?: number }> {
	const result: { posts?: number; pages?: number; media?: number } = {};

	try {
		// Fetch with per_page=1 to get total from headers
		const [postsRes, pagesRes, mediaRes] = await Promise.allSettled([
			ssrfSafeFetch(`${siteUrl}/wp-json/wp/v2/posts?per_page=1`, {
				signal: AbortSignal.timeout(5000),
			}),
			ssrfSafeFetch(`${siteUrl}/wp-json/wp/v2/pages?per_page=1`, {
				signal: AbortSignal.timeout(5000),
			}),
			ssrfSafeFetch(`${siteUrl}/wp-json/wp/v2/media?per_page=1`, {
				signal: AbortSignal.timeout(5000),
			}),
		]);

		if (postsRes.status === "fulfilled" && postsRes.value.ok) {
			const total = postsRes.value.headers.get("X-WP-Total");
			if (total) result.posts = parseInt(total, 10);
		}

		if (pagesRes.status === "fulfilled" && pagesRes.value.ok) {
			const total = pagesRes.value.headers.get("X-WP-Total");
			if (total) result.pages = parseInt(total, 10);
		}

		if (mediaRes.status === "fulfilled" && mediaRes.value.ok) {
			const total = mediaRes.value.headers.get("X-WP-Total");
			if (total) result.media = parseInt(total, 10);
		}
	} catch {
		// Counts are optional, continue without them
	}

	return result;
}
