import fs from "node:fs";
import { fileURLToPath } from "node:url";

const source = new URL("../styles/", import.meta.url);
const output = new URL("../public/styles.css", import.meta.url);

// Each source file ends with one newline. Preserve the blank line between
// sections and the original cascade, including late mobile and theme rules.
export function assembleStyles() {
  const names = fs.readdirSync(source).filter(name => name.endsWith(".css")).sort();
  const prefixes = new Set();
  return names.map(name => {
    const prefix = name.match(/^([0-9]{3})-[a-z0-9-]+\.css$/)?.[1];
    if (!prefix || prefixes.has(prefix)) throw new Error("Invalid or duplicate stylesheet position: " + name);
    prefixes.add(prefix);
    return fs.readFileSync(new URL(name, source), "utf8").replaceAll("\r\n", "\n");
  }).join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(output, assembleStyles());
}
