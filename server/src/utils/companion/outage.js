import { loadMediaConfig } from "../configStore.js";
import { runConnectionCheck } from "../connectionChecks.js";
import { isProviderOutage } from "./errors.js";

async function tmdbAnswers() {
  const { tmdb } = await loadMediaConfig();
  return (await runConnectionCheck("tmdb", { key: tmdb?.apiKey }, { lane: "sync" })).ok;
}

/**
 * True when the metadata service is away for every title, so the job had better rest. When it does answer, the trouble is
 * this one title's, and it must not hold the others up. `answers` is only replaced in tests.
 */
export async function metadataIsAway(error, answers = tmdbAnswers) {
  if (!isProviderOutage(error)) return false;
  // After a rate limit Plekt asks nothing for a while, so one request of its own proves nothing.
  return Number(error.status) === 429 || !await answers().catch(() => false);
}
