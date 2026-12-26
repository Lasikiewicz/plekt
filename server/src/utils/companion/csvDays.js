import { db } from "../../db.js";
import { localDay } from "./playRules.js";

// A simple Netflix CSV gives the day in the account's own time zone, while Plekt keeps
// a Companion watch in UTC. Near midnight those are different days for one viewing.
const listDays = db.prepare(`SELECT l.watch_record_id AS id, o.time_zone, COALESCE(o.approved_watched_at, o.watched_at) AS at
  FROM companion_watch_links l JOIN companion_observations o ON o.id = l.observation_id WHERE o.service = 'netflix'`);

/** Reads the day a stored watch has in a CSV made of days only (`dayOnly`), or in UTC. */
export function csvDayReader(dayOnly) {
  const days = new Map(dayOnly ? listDays.all().map((row) => [String(row.id), localDay(row.at, row.time_zone)]) : []);
  return (record) => days.get(String(record.id)) || String(record.watched_at || "").slice(0, 10);
}
