import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** The paths `.gitmodules` declares. */
export const submodulePaths = (root: string): readonly string[] => {
  const config = path.join(root, ".gitmodules");
  if (!existsSync(config)) {
    return [];
  }
  const source = readFileSync(config, "utf-8");
  const paths: string[] = [];
  for (const rawLine of source.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("path")) {
      continue;
    }
    const rest = line.slice("path".length).trimStart();
    if (!rest.startsWith("=")) {
      continue;
    }
    const value = rest.slice(1).trim();
    if (value !== "") {
      paths.push(value);
    }
  }
  return paths;
};
