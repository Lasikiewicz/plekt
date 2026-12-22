// Silo only offers a webhook user for profile mapping after it has seen an
// event from that user. A pasted webhook therefore gets one event for a title
// that does not exist: the user can be mapped straight away, and a wrong URL
// is found before it is saved.
import { buildSiloWebhookPayload, postSiloTimestampedWebhook } from "./siloSyncClient.js";

/** Returns { ok } or { ok: false, invalidUrl } without exposing the webhook secret. */
export async function announceSiloWebhookUser({ webhookUrl, externalUserId, profileName = "", fetchImpl } = {}) {
  const result = await postSiloTimestampedWebhook({
    webhookUrl,
    payload: buildSiloWebhookPayload({
      action: "unwatched", sourceTimestamp: new Date().toISOString(),
      siloTarget: { contentId: "plekt-connection-check", mediaType: "movie", title: "Plekt connection check" },
      externalUserId, externalUserName: profileName ? `Plekt: ${profileName}` : "Plekt",
    }),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  return result.ok ? { ok: true } : { ok: false, invalidUrl: [401, 403, 404].includes(result.status) };
}
