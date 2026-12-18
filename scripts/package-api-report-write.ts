#!/usr/bin/env bun

// Regenerates published package API reports, laid out as the repository
// formatter lays out JSON. The check (package-api-report.ts) runs under the
// offline network preload, so the formatter is reached only here.
//
// With no arguments every published package's report is regenerated, which
// needs every package's derived export targets (the CLI's capability shards
// among them). A job that owns only some reports names their package
// directories, so it neither needs nor rewrites the others:
//   bun scripts/package-api-report-write.ts packages/ai-catalog
import { writeFileSync } from "node:fs";
import path from "node:path";

import { formattedArtifactsLikeRepository } from "./generated-artifacts";
import {
  generateApiReport,
  PackageApiError,
  publishedPackageDirs,
  REPORT_FILE,
  ROOT,
} from "./package-api-report";

/** The package directories whose reports to write: all, or the named ones. */
export const selectReportPackages = (
  requested: readonly string[],
  published: readonly string[],
): string[] => {
  const unknown = requested.filter((dir) => !published.includes(dir));
  if (unknown.length > 0) {
    throw new PackageApiError({
      message: `Not a published package directory: ${unknown.join(", ")}. Name one of: ${published.join(", ")}`,
    });
  }
  return requested.length === 0
    ? [...published]
    : published.filter((dir) => requested.includes(dir));
};

if (import.meta.main) {
  const packageDirs = selectReportPackages(
    process.argv.slice(2),
    publishedPackageDirs(),
  );
  const reportEntries = [];
  for (const relative of packageDirs) {
    reportEntries.push({
      path: `${relative}/${REPORT_FILE}`,
      contents: JSON.stringify(
        await generateApiReport(path.join(ROOT, relative)),
        null,
        2,
      ),
    });
  }
  const reports = await formattedArtifactsLikeRepository(reportEntries);
  for (const report of reports) {
    writeFileSync(path.join(ROOT, report.path), report.contents);
  }
  console.log(
    `Published package API reports: regenerated ${packageDirs.join(", ")}.`,
  );
}
