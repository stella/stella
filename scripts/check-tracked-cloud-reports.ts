import path from "node:path";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths.ts";

export const trackedCloudReports = (root: string) =>
  trackedPaths(root).filter(
    (trackedPath) =>
      path.posix.basename(trackedPath).toLowerCase() === "cloud_report.md",
  );

if (import.meta.main) {
  const reports = trackedCloudReports(process.cwd());
  for (const report of reports) {
    console.error(`Tracked cloud task report: ${JSON.stringify(report)}`);
  }
  if (reports.length > 0) {
    process.exitCode = 1;
  }
}
