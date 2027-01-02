import { createLoopStore } from "./loopStore.js";

// Plex Personal Media has no shared ids, so Plekt's own mark comes back from Plex
// looking like a viewing. Plex stamps it with the time of the mark: the claim is
// the item and that time, so a viewing at any other time is still recorded.
const ECHO_WINDOW_MS = 2 * 60 * 1000;
// The recent watch poll re-reads an old mark for as long as Plex lists it.
const CLAIM_TTL_SECONDS = 5 * 365 * 24 * 60 * 60;
const MARKS_KEPT = 10;

const keyFor = (ratingKey) => `plex_personal_mark:${ratingKey}`;
// A single legacy server has no connection of its own, and is stored as "".
const scopeOf = (connectionId) => (/^(legacy:)?plex$/i.test(connectionId || "") ? "" : String(connectionId || ""));

// Each mark is "time@connection".
async function marksFor(store, ratingKey) {
  return String(await store.get(keyFor(ratingKey)) || "").split(",").filter(Boolean);
}

const save = (store, ratingKey, marks) => store.put(keyFor(ratingKey), marks.join(","), { expirationTtl: CLAIM_TTL_SECONDS });

/** Claims the mark about to be written. Returns a function that takes the claim back, for a write Plex refused. */
export async function claimPlexPersonalEcho(ratingKey, connectionId = "") {
  if (!ratingKey) return null;
  const store = createLoopStore();
  const mark = `${Date.now()}@${scopeOf(connectionId)}`;
  await save(store, ratingKey, [...await marksFor(store, ratingKey), mark].slice(-MARKS_KEPT));
  return async () => save(store, ratingKey, (await marksFor(store, ratingKey)).filter((entry) => entry !== mark));
}

/** Whether a viewed time Plex reports for this item is Plekt's own mark on that server. */
export async function isPlexPersonalEcho(ratingKey, viewedAt, connectionId = "") {
  const viewed = viewedAt ? Date.parse(viewedAt) : Date.now();
  if (!ratingKey || !Number.isFinite(viewed)) return false;
  const scope = scopeOf(connectionId);
  return (await marksFor(createLoopStore(), ratingKey)).some((entry) => {
    const [at, server = ""] = entry.split("@");
    return Math.abs(viewed - Number(at)) <= ECHO_WINDOW_MS && (!server || !scope || server === scope);
  });
}
