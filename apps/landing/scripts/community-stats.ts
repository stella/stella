import { panic } from "better-result";
import { rename, writeFile } from "node:fs/promises";

// Count published workspace and editor packages once. Exclude native platform
// variants installed alongside the primary packages.
export const packages = [
  "agent-input",
  "ai-catalog",
  "anonymize-chat",
  "auth-model",
  "business-registries",
  "calculations",
  "chat",
  "cli",
  "conditions",
  "country-codes",
  "docx-core",
  "docx-utils",
  "fetch",
  "folio-agents",
  "folio-cli",
  "folio-core",
  "folio-fonts",
  "folio-nuxt",
  "folio-react",
  "folio-vue",
  "html",
  "mcp-kit",
  "money",
  "scan-engine",
  "ssr-kit",
  "ssr-testkit",
  "stable-stringify",
  "start-runtime",
  "template-conditions",
  "text-normalize",
  "ui",
  "utf8-boundaries",
  "workspace-model",
  "workspace-ui",
];

const coverageUrl = "https://api.stll.app/v1/case/coverage";
type ReadJson = (url: string) => Promise<unknown>;

function count(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return panic("Invalid community count");
  }
  return value;
}

export function precedingMonth(now: Date) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 10),
    end: new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10),
  };
}

export async function collect(now: Date, read: ReadJson) {
  const { start, end } = precedingMonth(now);
  const coverage = await read(coverageUrl);
  if (
    !coverage ||
    typeof coverage !== "object" ||
    !("unreadParts" in coverage) ||
    !Array.isArray(coverage.unreadParts) ||
    coverage.unreadParts.length ||
    !("totals" in coverage) ||
    !coverage.totals ||
    typeof coverage.totals !== "object" ||
    !("searchable" in coverage.totals)
  ) {
    return panic("Incomplete case law coverage");
  }
  const decisions = count(coverage.totals.searchable);
  if (!decisions) {
    return panic("Empty case law coverage");
  }
  let downloads = 0;
  const batchSize = 4;
  for (let i = 0; i < packages.length; i += batchSize) {
    const batch = await Promise.all(
      packages.slice(i, i + batchSize).map(async (slug) => {
        const name = `@stll/${slug}`;
        const row = await read(
          `https://api.npmjs.org/downloads/point/${start}:${end}/@stll%2F${slug}`,
        );
        if (
          !row ||
          typeof row !== "object" ||
          !("package" in row) ||
          row.package !== name ||
          !("start" in row) ||
          row.start !== start ||
          !("end" in row) ||
          row.end !== end ||
          !("downloads" in row)
        ) {
          return panic(`Incomplete npm statistics for ${name}`);
        }
        return count(row.downloads);
      }),
    );
    for (const value of batch) {
      downloads += value;
    }
  }
  if (!downloads) {
    return panic("Empty download statistics");
  }
  return { decisions, downloads, start, end };
}

if (import.meta.main) {
  const stats = await collect(new Date(), async (url) => {
    if (url.startsWith("https://api.npmjs.org/")) {
      await Bun.sleep(3500);
    }
    const response = await fetch(url, {
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (!response.ok) {
      return panic(`HTTP ${response.status} for ${url}`);
    }
    return response.json();
  });
  const target = new URL("../src/data/community-stats.json", import.meta.url);
  const temp = new URL(`${target.href}.tmp`);
  await writeFile(temp, `${JSON.stringify(stats, null, 2)}\n`);
  await rename(temp, target);
}
