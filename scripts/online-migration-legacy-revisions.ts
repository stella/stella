import { panic } from "better-result";

/** The frozen ledger of online migration entries that keep an integer revision. */
export const LEGACY_REVISIONS_LEDGER =
  "scripts/online-migration-legacy-revisions.json";

/**
 * Parses the ledger into `id -> revision`. Anything but an object of positive
 * integer revisions fails: a ledger read as empty would turn every legacy
 * entry into a refused new one.
 */
export const parseLegacyRevisions = (
  text: string,
  label: string,
): ReadonlyMap<string, number> => {
  const parsed: unknown = JSON.parse(text);
  const revisions =
    typeof parsed === "object" && parsed !== null && "revisions" in parsed
      ? parsed.revisions
      : undefined;
  if (typeof revisions !== "object" || revisions === null) {
    return panic(`${label} must hold a "revisions" object of id to revision`);
  }
  const entries = Object.entries(revisions);
  for (const [id, revision] of entries) {
    if (
      id.length === 0 ||
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision <= 0
    ) {
      panic(`${label}: ${id} must map to a positive integer revision`);
    }
  }
  return new Map(
    entries.flatMap(([id, revision]) =>
      typeof revision === "number" ? [[id, revision] as const] : [],
    ),
  );
};
