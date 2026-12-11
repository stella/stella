/** Body of the in-archive notice listing files that could not be fetched. */
export const buildErrorManifest = (failedPaths: readonly string[]): string =>
  [
    "Some files could not be included in this archive.",
    "",
    `${failedPaths.length} file(s) failed to download and are missing:`,
    ...failedPaths.map((path) => `  - ${path}`),
    "",
    "Please try the download again. If the problem continues, contact support.",
    "",
  ].join("\n");
