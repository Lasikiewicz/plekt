// The titles an initial server sync leaves out as unclear (decision 96). Each gets
// one activity log line that names the server and what it could be, and counts
// in the result's `held`.

import { idsOf, showNameOf } from "./titleResolver.js";
import { confusedWith, titleLabel } from "./withheldItems.js";

export function createHeldLog(serverLabel, logger) {
  const lines = new Set();
  const add = (key, line) => {
    const id = JSON.stringify(key);
    if (lines.has(id)) return;
    lines.add(id);
    logger(`Held: ${line}`);
  };
  const where = (sides) => [
    sides.includes("plekt") && "in Plekt",
    sides.some((side) => side !== "plekt") && `on ${serverLabel}`,
  ].filter(Boolean).join(" and ");
  const named = (confused = []) => confused.map((entry) => `${titleLabel(entry.title, entry.ids)} ${where(entry.sides)}`.trim());
  const couldBe = (title, confused) => {
    const names = named(confused);
    if (!names.length) return `two different titles are called "${showNameOf(title)}", and no id says which one this is`;
    return `it could be ${names.join(" or ")}${names.length > 1 ? "" : " or another title of that name"}, and no id says which`;
  };
  const blockedBy = (entries, sides, others) => {
    const names = named(others);
    return `the entry ${entries.map((name) => `"${name}"`).join(", ")} ${where(sides)} could be this title${names.length ? ` or ${names.join(" or ")}` : ""}, and no id says which`;
  };
  const keyOf = (side, media) => [side, media.type, media.title, media.season ?? null, media.episode ?? null, idsOf(media)];

  return {
    get count() { return lines.size; },

    // A same-named title that a push looked for by id and did not find.
    noMatch(media) {
      add(keyOf("push", media), `${titleLabel(media.title, idsOf(media))} was not sent to ${serverLabel}: another title has this name, and no item there has its id.`);
    },

    // A watch a push cannot send because nothing says which item it is.
    noIds({ title, type = "", season = null, episode = null }) {
      const place = episode != null && !/S\d+E\d+/i.test(title) ? ` S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}` : "";
      add(["no_ids", type, title, season, episode], `"${title}"${place} was not sent to ${serverLabel}. Plekt has no IMDb, TMDB or TVDB id for it, so it cannot be matched to an item there. Use Fix Match in Plekt.`);
    },

    // An episode of a shared file that Plekt holds as unwatched.
    unwatchedInFile(media) {
      add(["unwatched_in_file", media.title, idsOf(media)], `${titleLabel(media.title, idsOf(media))} on ${serverLabel} was not imported: it is in a file with another episode, and Plekt holds it as unwatched.`);
    },

    // A file claiming more episodes than can be checked.
    fileTooLong(item, reason) {
      add(["file_too_long", item.title ?? item.Name, item.season, item.episode], reason);
    },

    // A watched episode of a series the server holds no id for (item 206).
    noSeriesIds({ title, season = null, episode = null }) {
      add(["no_series_ids", title, season, episode], `"${title}" on ${serverLabel} was not imported: its series has no IMDb, TMDB or TVDB id, so it cannot be identified.`);
    },

    // `media` could itself be several titles. `side` is "server" or "plekt".
    unclear(side, media, action, candidates) {
      add(keyOf(side, media), `${titleLabel(media.title, idsOf(media))} ${action}: ${couldBe(media.title, confusedWith(candidates))}.`);
    },

    // `doubts` are the resolver's unclear entries that could be `title`.
    blocked(side, media, action, title, doubts) {
      const entries = [...new Set(doubts.map((entry) => String(entry.item.title || "")))].sort();
      const others = [...new Set(doubts.flatMap((entry) => entry.candidates))].filter((other) => other !== title);
      add(keyOf(side, media), `${titleLabel(media.title, idsOf(media))} ${action}: ${blockedBy(entries, doubts.map((entry) => (entry.plekt ? "plekt" : entry.side)), confusedWith(others))}.`);
    },

    // What a Force Sync preview left out for the same reasons.
    planSkips(skipped = []) {
      for (const entry of skipped) {
        const key = [entry.code, entry.mediaKey, entry.title];
        const label = titleLabel(entry.title, entry.ids);
        if (entry.code === "unclear_server_item") {
          add(key, `${label} on ${serverLabel} was not changed: ${couldBe(entry.title, entry.confusedWith)}.`);
        } else if (entry.code === "unclear_plekt_item") {
          add(key, `${label} in Plekt was not sent to ${serverLabel}: ${couldBe(entry.title, entry.confusedWith)}.`);
        } else if (entry.code === "unwatch_blocked") {
          add(key, `${label} was not marked unwatched on ${serverLabel}: ${blockedBy(entry.entries || [entry.title], String(entry.side || "").split(", "), entry.otherTitles)}.`);
        } else if (entry.code === "state_unknown" || entry.code === "shared_file_state") {
          add(key, `${label} was not changed on ${serverLabel}: ${entry.reason}`);
        } else if (entry.code === "opposing_states") {
          add(key, `${label} was not changed on ${serverLabel}: Plekt holds it as both watched and unwatched under different identities. Fix the duplicate match.`);
        }
      }
    },
  };
}
