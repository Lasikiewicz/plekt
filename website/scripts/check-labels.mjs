import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Standalone label gate: catches deprecated/renamed UI labels across site pages and docs,
// while explicitly allowlisting deliberate migration notes ("formerly", "replaces", etc.).
const websiteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scanRoots = [
  path.join(websiteRoot, "src", "pages"),
  path.join(websiteRoot, "src", "content", "docs"),
];

const RULES = [
  {
    id: "old-add-missing-watches",
    pattern: /\bAdd missing watches\b/i,
    replacement: "Send watched to servers",
  },
  {
    id: "old-check-for-missed-plays",
    pattern: /\bCheck for missed plays\b/i,
    replacement: "Get watched from servers",
  },
  {
    id: "old-brand-version-badge",
    pattern: /\bPLEMBFIN\s+v\d+\.\d+/i,
    replacement: "Plekt v<version>",
  },
  {
    id: "old-plembfin-domain",
    pattern: /https?:\/\/plembfin\.com/i,
    replacement: "https://plekt.net",
  },
  {
    id: "no-em-dash",
    pattern: /—/,
    replacement: "comma, colon, period, or pipe (|)",
  },
];

// Explicit allowlist for deliberate migration/historical notes.
const ALLOW_FILES = new Set([
  "src/pages/changelog.astro",
  "src/content/docs/upgrading-from-plembfin.mdx",
]);
const ALLOW_LINE_MARKERS = [
  /\bformerly\b/i,
  /\breplaces\b/i,
  /\breplaced\b/i,
  /\brename[sd]?\b/i,
  /\bpreviously\b/i,
  /\bused to be\b/i,
  /\bolder\b/i,
  /\blegacy\b/i,
];

function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walkFiles(p);
    return /\.(astro|mdx)$/i.test(e.name) ? [p] : [];
  });
}

const failures = [];
let scanned = 0;

for (const root of scanRoots) {
  for (const file of walkFiles(root)) {
    const rel = path.relative(websiteRoot, file).replaceAll(path.sep, "/");
    if (ALLOW_FILES.has(rel)) continue;
    scanned += 1;
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (ALLOW_LINE_MARKERS.some((re) => re.test(line))) continue;
      for (const rule of RULES) {
        if (rule.pattern.test(line)) {
          failures.push(`${rel}:${i + 1} [${rule.id}] found deprecated label; use "${rule.replacement}" (or add explicit migration context)`);
        }
      }
    }
  }
}

if (failures.length) {
  console.error(`Label check failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}

// Layout rule: never constrain headings, intros, or article containers to narrow ch/px widths that wrap early.
const cssPath = path.join(websiteRoot, "src", "styles", "v2.css");
if (fs.existsSync(cssPath)) {
  const css = fs.readFileSync(cssPath, "utf8");
  const earlyWrapMatches = [...css.matchAll(/(?:^|[}\s])([^{};]*(?:h1|h2|hero-lead|section-intro|article-body|docs-main|docs-index-main|story-copy)[^{};]*)\{([^}]*)\}/gm)];
  const cssFailures = [];
  for (const [, selector, body] of earlyWrapMatches) {
    if (/max-width\s*:\s*(?:\d+ch|[1-6]\d{2}px)/i.test(body)) {
      cssFailures.push(`v2.css selector "${selector.trim()}" has a narrow max-width that causes early wrapping`);
    }
  }
  if (cssFailures.length) {
    console.error(`Layout wrapping check failed:\n- ${cssFailures.join("\n- ")}`);
    process.exit(1);
  }
}

console.log(`Label check passed (${scanned} pages/guides scanned, ${RULES.length} rules, no early-wrap caps in v2.css).`);
