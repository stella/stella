/**
 * Path reservation for uploaded skill resources.
 *
 * Pure and synchronous so a multi-file drop can reserve every path up front
 * against one shared set: each reservation mutates `takenPaths`, so two
 * identically named files in the same drop land on distinct paths
 * (`references/foo.md`, `references/foo-2.md`) instead of both deriving the same
 * path from a set that has not seen the first upload yet.
 */

/** Sanitized skill-resource filenames: lowercase alphanumeric plus dot,
 *  underscore, and hyphen, never leading with a separator. */
export const FILENAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u;

export type ReservePathResult =
  { type: "ok"; path: string } | { type: "invalid" };

/** The upload endpoint keeps original bytes, so keep their extension. */
export const reserveReferencesPath = (
  fileName: string,
  takenPaths: Set<string>,
  folder = "references",
): ReservePathResult => {
  const sanitizedName = fileName
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{M}\p{N}._-]/gu, "-");
  if (!/^[\p{L}\p{N}]/u.test(sanitizedName)) {
    return { type: "invalid" };
  }
  const extMatch = /(?<ext>\.[^.]+)?$/u.exec(sanitizedName);
  const ext = extMatch?.groups?.["ext"] ?? "";
  const stem = ext ? sanitizedName.slice(0, -ext.length) : sanitizedName;
  const prefix = folder ? `${folder}/` : "";
  let path = `${prefix}${sanitizedName}`;
  let suffix = 1;
  while (takenPaths.has(path)) {
    suffix += 1;
    path = `${prefix}${stem}-${suffix}${ext}`;
  }
  takenPaths.add(path);
  return { type: "ok", path };
};
