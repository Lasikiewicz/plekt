import { fetchEmbyItemState } from "./embyClient.js";
import { createEmbyLikeAdapter, createEmbyLikeHandlers, embyLikeHttp } from "./syncWizardMatchEmbyLike.js";

// Pull in "Match on server" for Emby movies: Emby's remote-identify candidates, each with its real ProviderIds,
// are checked against Plekt's IDs before the one write (Apply). See syncWizardMatchEmbyLike.js for the rules.
const embyHeaders = (config) => ({ Accept: "application/json", "X-Emby-Token": config.apiKey });
export const embyMatchOps = embyLikeHttp({ headers: embyHeaders, readItem: fetchEmbyItemState });
export const embyMatchAdapter = createEmbyLikeAdapter("emby", embyMatchOps);
export const createEmbyMatchHandlers = (options) => createEmbyLikeHandlers(embyMatchAdapter, options);
