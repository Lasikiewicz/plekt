// What a Force Sync or initial sync leaves out, and why (decision 96). "withheld"
// entries are items nothing was done with; "notice" entries explain something.

import { ID_KINDS, titleIds } from "./titleResolver.js";

export const UNCLEAR_REASON = "Left out: two different titles have this name, and this entry has no id that says which one it is. Correct its match on the server.";
export const BLOCKED_REASON = "Not marked unwatched: an entry that could be this title has no id that says which one it is. Correct its match.";
export const IDENTITY_REASON = "Left out: what Plekt knows about this title changed after the preview. Create a fresh preview.";

const idText = (item) => ID_KINDS.filter((kind) => item[kind]).map((kind) => `${kind === "imdb" ? "IMDb" : kind.toUpperCase()} ${item[kind]}`).join(", ");

// A title in a log line, with the ids that tell it from another of that name.
export function titleLabel(title, ids = {}) {
  const text = idText(ids);
  return `"${title}"${text ? ` (${text})` : ""}`;
}
export function namesakeReason(title, others = []) {
  const where = (item) => `${[...(item.watchedOn || [])].sort().join(", ")} (${idText(item)})`;
  return `Kept apart because the ids differ: ${[title, ...others].map(where).sort().join("; ")}. If this is one title, correct its match on the server.`;
}

const sideOf = (item) => String(item.targetKey || item.connectionId || item.source || "");

// The titles an entry was confused with, as resolveTitles names them.
export function confusedWith(titles = []) {
  return titles.map((title) => {
    const members = [...title.servers, ...title.plekt];
    const ids = titleIds(members);
    return {
      title: members.map((item) => String(item.title || "")).sort()[0] || "",
      sides: [...new Set([...title.servers.map(sideOf), ...(title.plekt.length ? ["plekt"] : [])])].filter(Boolean).sort(),
      ids: Object.fromEntries(ID_KINDS.filter((kind) => ids[kind]).map((kind) => [kind, ids[kind]])),
    };
  }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

export const withheld = (code, fields) => ({ code, kind: "withheld", ...fields });
export const notice = (code, fields) => ({ code, kind: "notice", ...fields });

export function countSkipped(skipped = []) {
  const byCode = {};
  let withheldCount = 0;
  for (const entry of skipped) {
    byCode[entry.code || "other"] = (byCode[entry.code || "other"] || 0) + 1;
    if (entry.kind !== "notice") withheldCount += 1;
  }
  return { withheld: withheldCount, notice: skipped.length - withheldCount, byCode };
}

export function pageSkipped(skipped = [], { page = 1, pageSize = 50, kind = "" } = {}) {
  const wanted = kind === "notice" ? "notice" : "withheld";
  const entries = skipped.filter((entry) => (entry.kind === "notice") === (wanted === "notice"));
  const size = Math.min(Math.max(Number(pageSize) || 50, 1), 200);
  const totalPages = Math.max(1, Math.ceil(entries.length / size));
  const current = Math.min(Math.max(Number(page) || 1, 1), totalPages);
  return {
    kind: wanted,
    page: current,
    pageSize: size,
    total: entries.length,
    totalPages,
    counts: countSkipped(skipped),
    items: entries.slice((current - 1) * size, current * size),
  };
}
