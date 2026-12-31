// Opt-in slow query timing, in the same style as PLEKT_DEBUG_HTTP.
//
// PLEKT_DEBUG_SQL=1 logs one line per routed statement call that takes at least
// PLEKT_DEBUG_SQL_THRESHOLD_MS (default 100). Off, a statement is returned
// untouched, so normal installs pay nothing.
//
// Only a label is kept: the verb, the first table and a short hash of the
// statement text to tell two queries on one table apart. Never the statement
// itself or its values, which can carry titles and ids.
import { createHash } from "node:crypto";
import { brandEnv } from "./brandEnv.js";

const MAX_LABELS = 100;
const OTHER_LABEL = "other";
const TIMED_METHODS = ["get", "all", "run"];

export function sqlLabel(sql) {
  // Without comments and quoted text, a word after FROM can only be SQL.
  const text = String(sql).replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'(?:[^']|'')*'/g, "''");
  const verb = /^\s*(select|with|insert|update|delete|replace|pragma)\b/i.exec(text)?.[1]?.toUpperCase() || "SQL";
  const table = /\b(?:from|into|update)\s+([a-z_][a-z0-9_]{0,63})\b/i.exec(text)?.[1] || "";
  const hash = createHash("sha256").update(String(sql)).digest("hex").slice(0, 8);
  return [verb, table, `#${hash}`].filter(Boolean).join(" ");
}

export function createSqlTelemetry({
  enabled = ["1", "true"].includes(String(brandEnv("DEBUG_SQL") || "").toLowerCase()),
  thresholdMs = Number(brandEnv("DEBUG_SQL_THRESHOLD_MS") || 100),
  logger = console.log,
} = {}) {
  const slow = new Map();

  function record(label, ms) {
    const key = slow.has(label) || slow.size < MAX_LABELS ? label : OTHER_LABEL;
    const entry = slow.get(key) || { label: key, count: 0, totalMs: 0, maxMs: 0 };
    entry.count += 1;
    entry.totalMs += ms;
    entry.maxMs = Math.max(entry.maxMs, ms);
    slow.set(key, entry);
    logger(`[slow-sql] ${key} ms=${ms.toFixed(1)}`);
  }

  function time(sql, statement) {
    if (!enabled) return statement;
    const label = sqlLabel(sql);
    for (const method of TIMED_METHODS) {
      const run = statement[method];
      statement[method] = (...args) => {
        const started = performance.now();
        try {
          return run(...args);
        } finally {
          const ms = performance.now() - started;
          if (ms >= thresholdMs) record(label, ms);
        }
      };
    }
    return statement;
  }

  return { time, slowQueries: () => [...slow.values()].sort((a, b) => b.totalMs - a.totalMs) };
}

const shared = createSqlTelemetry();
export const timeSlowSql = shared.time;
