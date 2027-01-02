// A media object carries one bare `provider_item_id`: the native id of the
// provider that produced it. The same object is then handed to every outbound
// target (see clientFor/clientProgressFor in syncOrchestrator.js), so reading
// that field without checking whose id it is addresses the wrong library.
//
// This is how a Plex ratingKey reached Jellyfin's progress endpoint and failed
// with a 400. The 400 was luck: Emby and Jellyfin ids are usually 32-character
// GUIDs that cannot collide with a numeric Plex key, but Emby installations
// also issue short numeric ids, and there the same mistake is a silent,
// successful write to an unrelated title.
//
// Per-provider `provider_items` entries are always safe - they are already
// keyed by provider - and so are explicitly named aliases like `emby_id`.
// Only the unqualified field needs the source check.
const PROVIDERS = ["plex", "emby", "jellyfin", "silo"];

function extractIdStrings(raw) {
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return values
    .map((value) => String(value?.id || value?.Id || value || "").trim())
    .filter(Boolean);
}

export function providerItemScopeKey(provider, { connectionId = "", serverId = "" } = {}) {
  const target = String(provider || "").trim().toLowerCase();
  if (!target) return "";
  const connId = String(connectionId || "").trim();
  if (connId) return `${target}:conn:${connId}`;
  const srvId = String(serverId || "").trim();
  if (srvId) return `${target}:server:${srvId}`;
  return target;
}

export function attachNativeProviderItemId(media = {}, provider, itemId, { connectionId = "", serverId = "" } = {}) {
  const target = String(provider || "").trim().toLowerCase();
  const id = String(itemId ?? "").trim();
  if (!target || !id) return media;
  const key = providerItemScopeKey(target, { connectionId, serverId });
  const existingMap = media?.provider_items || media?.providerItems || {};
  const nextMap = { ...existingMap };
  const current = extractIdStrings(nextMap[key]);
  nextMap[key] = [...new Set([...current, id])];
  return {
    ...media,
    provider_items: nextMap,
    providerItems: nextMap,
  };
}

export function nativeProviderItemIds(media = {}, provider, options = {}) {
  const target = String(provider || "").trim().toLowerCase();
  if (!target) return [];
  const configured = media?.provider_items || media?.providerItems || {};
  const optConnId = String(options?.connectionId || "").trim();
  const optServerId = String(options?.serverId || "").trim();
  const ids = [];

  if (optConnId) {
    ids.push(...extractIdStrings(configured[`${target}:conn:${optConnId}`]));
    ids.push(...extractIdStrings(configured[`${target}:${optConnId}`]));
  }
  if (optServerId) {
    ids.push(...extractIdStrings(configured[`${target}:server:${optServerId}`]));
  }

  // Never allow bare/unscoped numeric IDs to cross server/connection boundaries.
  const mediaConnId = String(
    media?.sourceConnectionId
      || media?.source_connection_id
      || media?.connectionId
      || media?.connection_id
      || "",
  ).trim();
  const mediaServerId = String(
    media?.sourceServerId
      || media?.source_server_id
      || media?.serverId
      || media?.server_id
      || "",
  ).trim();
  const hasScopeConflict = Boolean(
    (optConnId && mediaConnId && mediaConnId !== optConnId)
    || (optServerId && mediaServerId && mediaServerId !== optServerId),
  );

  if (!hasScopeConflict) {
    ids.push(...extractIdStrings(configured[target]));

    for (const key of [`${target}_id`, `${target}Id`]) {
      const alias = String(media?.[key] || "").trim();
      if (alias) ids.push(alias);
    }

    // The bare id is accepted unless it can be attributed to someone else.
    // Rejecting it outright would break every caller that legitimately passes a
    // native id without naming a source, so the test is "do we have evidence
    // this id belongs to a different provider", not "did anyone vouch for it".
    const own = String(media?.provider_item_id || media?.providerItemId || "").trim();
    if (own && !ids.includes(own)) {
      const source = String(media?.provider || media?.source || "").trim().toLowerCase();
      const claimedByAnotherSource = PROVIDERS.includes(source) && source !== target;
      const allowedKeys = new Set([
        target,
        ...(optConnId ? [`${target}:conn:${optConnId.toLowerCase()}`, `${target}:${optConnId.toLowerCase()}`] : []),
        ...(optServerId ? [`${target}:server:${optServerId.toLowerCase()}`] : []),
      ]);
      const listedUnderAnotherOwner = Object.entries(configured).some(([key, other]) => {
        const normalizedKey = String(key || "").trim().toLowerCase();
        if (allowedKeys.has(normalizedKey)) return false;
        const isOtherProvider = PROVIDERS.includes(normalizedKey) && normalizedKey !== target;
        const isOtherScope = Boolean(optConnId || optServerId) && normalizedKey.startsWith(`${target}:`);
        if (!isOtherProvider && !isOtherScope) return false;
        return extractIdStrings(other).includes(own);
      });
      if (!claimedByAnotherSource && !listedUnderAnotherOwner) ids.push(own);
    }
  }

  return [...new Set(ids)];
}

// For a title whose name another title has too (`sharedIdOnly`): a server item found
// by name counts only when it carries one of the requested ids.
export function sharesProviderId(ids = {}, providerIds = {}) {
  return [["imdb", "Imdb"], ["tmdb", "Tmdb"], ["tvdb", "Tvdb"]].some(([kind, field]) => {
    const wanted = String(ids?.[kind] || "").trim().toLowerCase();
    return wanted !== "" && wanted === String(providerIds?.[field] || "").trim().toLowerCase();
  });
}
