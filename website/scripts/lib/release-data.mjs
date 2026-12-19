export function parseEntries(markdown, releaseSummaries = new Map()) {
  return markdown
    .split(/^##\s+/m)
    .slice(1)
    .map((chunk) => {
      const lines = chunk.split(/\r?\n/);
      const header = lines.shift()?.trim() || "";
      const match = header.match(/^(v[^\s]+)(?:\s+-\s+(.+))?$/);
      if (!match) return null;

      const version = match[1].slice(1);
      const releaseSummary = releaseSummaries.get(version);
      const body = lines.join("\n").trim();
      const paragraphs = body.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
      const summary = paragraphs.find((part) => !part.startsWith("#") && !part.startsWith("-")) || "Release notes for this version.";
      const websiteMatch = body.match(/^\[Visit the Plembfin website\]\((https:\/\/plembfin\.com[^)]*)\)$/m);
      const detailBody = releaseSummary ? body.split(/^### Full changelog[ \t]*\r?$/m)[1] || "" : body;
      const bullets = [...detailBody.matchAll(/^[-*]\s+(.+)$/gm)]
        .map((item) => item[1].trim())
        .filter(Boolean);

      const sections = [];
      const highlights = [];
      let currentSection = null;
      let currentGroup = null;
      let inFullChangelog = Boolean(releaseSummary);
      // A release with curated highlights is laid out as "### New Features"
      // (a **title** line then its summary line), "### Full changelog", then
      // "####" sections and "#####" groups. Older entries use "###" and "####".
      const sectionPattern = () => (inFullChangelog ? /^####\s+(.+)$/ : /^###\s+(.+)$/);
      const groupPattern = () => (inFullChangelog ? /^#####\s+(.+)$/ : /^####\s+(.+)$/);
      let pendingHighlight = null;
      for (const line of detailBody.split(/\r?\n/)) {
        if (/^###\s+Full changelog\s*$/.test(line)) {
          inFullChangelog = true;
          currentSection = null;
          currentGroup = null;
          pendingHighlight = null;
          continue;
        }

        const sectionMatch = line.match(sectionPattern());
        if (sectionMatch) {
          currentSection = { title: sectionMatch[1].trim(), groups: [] };
          sections.push(currentSection);
          currentGroup = null;
          pendingHighlight = null;
          continue;
        }

        const groupMatch = line.match(groupPattern());
        if (groupMatch && currentSection) {
          currentGroup = { title: groupMatch[1].trim(), bullets: [] };
          currentSection.groups.push(currentGroup);
          continue;
        }

        if (!inFullChangelog && currentSection?.title === "New Features") {
          const titleMatch = line.match(/^\*\*(.+)\*\*\s*$/);
          if (titleMatch) {
            pendingHighlight = { title: titleMatch[1].trim(), summary: "" };
            highlights.push(pendingHighlight);
            continue;
          }
          if (pendingHighlight && !pendingHighlight.summary && line.trim()) {
            pendingHighlight.summary = line.trim();
            continue;
          }
        }

        const bulletMatch = line.match(/^[-*]\s+(.+)$/);
        if (!bulletMatch || !currentSection) continue;
        if (!currentGroup) {
          currentGroup = { title: "", bullets: [] };
          currentSection.groups.push(currentGroup);
        }
        currentGroup.bullets.push(bulletMatch[1].trim());
      }

      const hasNamedGroups = sections.some((section) =>
        section.groups.some((group) => group.title),
      );
      const fullSections = sections.filter((section) => section.groups.length);

      return {
        version,
        date: match[2] || "",
        title: match[1],
        summary: summary.replace(/\s+/g, " "),
        bullets,
        ...(websiteMatch ? { websiteUrl: websiteMatch[1] } : {}),
        ...(highlights.length ? { highlights } : {}),
        ...(releaseSummary ? { releaseSummary, sections: fullSections } : highlights.length ? { sections: fullSections } : hasNamedGroups ? { sections } : {}),
      };
    })
    .filter(Boolean);
}
