import { fetchJellyfinItemState } from "./jellyfinClient.js";
import { jellyfinAuthHeaders } from "./jellyfinAuth.js";
import { createEmbyLikeAdapter, createEmbyLikeHandlers, embyLikeHttp } from "./syncWizardMatchEmbyLike.js";

// Pull in "Match on server" for Jellyfin movies: Jellyfin's remote-identify candidates, each with its real ProviderIds,
// are checked against Plekt's IDs before the one write (Apply). See syncWizardMatchEmbyLike.js for the rules.
export const jellyfinMatchOps = embyLikeHttp({ headers: jellyfinAuthHeaders, readItem: fetchJellyfinItemState });
export const jellyfinMatchAdapter = createEmbyLikeAdapter("jellyfin", jellyfinMatchOps);
export const createJellyfinMatchHandlers = (options) => createEmbyLikeHandlers(jellyfinMatchAdapter, options);
