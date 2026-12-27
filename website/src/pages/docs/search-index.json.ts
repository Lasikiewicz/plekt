import { getCollection } from "astro:content";

export async function GET() {
  const entries = await getCollection("docs");
  const items = entries.map((entry) => {
    const slug = entry.id.replace(/\.(?:md|mdx)$/i, "");
    const raw = (entry.body || "")
      .replace(/^import\s+.*$/gm, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/[`*_#\[\]()>|]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 1200);
    return {
      slug,
      title: entry.data.heading || entry.data.title,
      description: entry.data.description,
      category: entry.data.category,
      text: raw,
    };
  });

  return new Response(JSON.stringify(items), {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
