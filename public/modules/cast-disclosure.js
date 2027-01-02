import { escapeAttribute, escapeHtml } from "./utils.js?v=2.8.0.0.12";
import { tmdbProfile } from "./images.js?v=2.8.0.0.12";

// Cast is revealed in steps of this many actors, as the People row in search is.
export const CAST_STEP = 10;

export function renderCastActor(actor = {}) {
  const avatarUrl = tmdbProfile(actor.profile_path);
  // An actor without a profile photo shows a "No image" box, not the app logo.
  const avatar = avatarUrl
    ? `<img class="cast-avatar-img" src="${escapeAttribute(avatarUrl)}" alt="${escapeAttribute(actor.name)}" loading="lazy" decoding="async" data-err="fav" />`
    : `<span class="cast-avatar-missing" role="img" aria-label="No image">No image</span>`;
  return `
            <div class="cast-member-card" style="cursor: pointer;" data-person-id="${escapeAttribute(actor.id)}" data-person-name="${escapeAttribute(actor.name)}">
              ${avatar}
              <span class="cast-actor-name">${escapeHtml(actor.name)}</span>
              <span class="cast-character-name">${escapeHtml(actor.character)}</span>
            </div>
          `;
}

function pendingCast(row) {
  try {
    const cast = JSON.parse(row.dataset.castPending || "[]");
    return Array.isArray(cast) ? cast : [];
  } catch {
    return [];
  }
}

// Appends the next CAST_STEP actors to a cast row and keeps the rest pending.
function revealNextCast(row) {
  const pending = pendingCast(row);
  if (!pending.length) return false;
  const next = pending.slice(0, CAST_STEP);
  row.insertAdjacentHTML("beforeend", next.map(renderCastActor).join(""));
  const rest = pending.slice(CAST_STEP);
  if (rest.length) row.dataset.castPending = JSON.stringify(rest);
  else delete row.dataset.castPending;
  return rest.length > 0;
}

// A cast row that does not overflow sideways would never scroll, so it keeps
// revealing until it does or the cast runs out.
function fillCastRow(row) {
  let guard = 0;
  // A row with no width is hidden (another page or tab), so it is filled later.
  while (row.isConnected && row.clientWidth > 0 && row.dataset.castPending && row.scrollWidth <= row.clientWidth + 1 && guard < 10) {
    revealNextCast(row);
    guard += 1;
  }
}

function fillAllCastRows(root = document) {
  for (const row of root.querySelectorAll?.(".cast-scroll-row[data-cast-pending]") || []) fillCastRow(row);
}

if (typeof document !== "undefined") {
  // Scrolling a cast row towards its end reveals the next step (no button).
  document.addEventListener("scroll", (event) => {
    const row = event.target;
    if (!(row instanceof Element) || !row.matches(".cast-scroll-row[data-cast-pending]")) return;
    if (row.scrollLeft + row.clientWidth < row.scrollWidth - 240) return;
    revealNextCast(row);
    fillCastRow(row);
  }, true);

  // A cast row rendered into the page (or re-rendered) is filled to its width.
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(".cast-scroll-row[data-cast-pending]")) fillCastRow(node);
          else fillAllCastRows(node);
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  }

  window.addEventListener("resize", () => fillAllCastRows());
}
