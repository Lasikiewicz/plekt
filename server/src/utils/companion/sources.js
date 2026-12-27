// The two sources a Companion watch can carry. They decide everything about sending,
// so no other name is ever used. Neither contains "import", "trakt" or a server name,
// which other code reads as a rule of its own.
export const COMPANION_SOURCE = "companion"; // watched in the last days: sent like any live watch
export const COMPANION_OLDER_SOURCE = "companion_history"; // kept in Plekt, never sent by itself

export const SERVICE_NAMES = { netflix: "Netflix", primevideo: "Prime Video" };

export const isCompanionSource = (source) => [COMPANION_SOURCE, COMPANION_OLDER_SOURCE].includes(String(source || "").toLowerCase());
export const isOlderCompanionSource = (source) => String(source || "").toLowerCase() === COMPANION_OLDER_SOURCE;
