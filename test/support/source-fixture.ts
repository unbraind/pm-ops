/** Copy a TypeScript entry and its relative imports into a source-only fixture. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parse } from "@babel/parser";

/** Leave package and Node imports to the fixture's normal module resolution. */
export function copySourceEntry(root: string, fixture: string, entry: string): void {
  const pending = new Set([resolve(root, entry)]);
  for (const source of pending) {
    const text = readFileSync(source, "utf8");
    const target = join(fixture, relative(root, source));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    if (source.endsWith(".json")) continue;
    for (const statement of parse(text, { sourceType: "module", plugins: ["typescript"] }).program.body) {
      if (!("source" in statement) || !statement.source) continue;
      const { value } = statement.source;
      if (/^\.{1,2}\//u.test(value)) pending.add(resolve(dirname(source), value));
    }
  }
}
