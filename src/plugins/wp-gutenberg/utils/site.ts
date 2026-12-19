import { sessionManager } from "../../../core/sessions.js";
import type { WpSite, WpSites } from "../../wp/sites.js";

/**
 * Pick the WordPress site for a wp-gutenberg tool call: the `site` param
 * when given; otherwise the site of the session tab's current page;
 * otherwise the first configured site.
 */
export function resolveToolSite(
  sites: WpSites,
  params: { site?: string; session_id?: string; tab_id?: string },
): WpSite {
  if (params.site) return sites.byName(params.site);
  if (params.session_id || params.tab_id) {
    const site = sites.forUrl(sessionManager.resolve(params.session_id, params.tab_id).page.url());
    if (site) return site;
  }
  return sites.first;
}
