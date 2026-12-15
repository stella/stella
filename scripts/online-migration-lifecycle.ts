/**
 * The rule `check-online-migration-lifecycle.ts` applies: an online migration
 * entry may be `finalized` only when the promoted release carries the same
 * entry (its lifecycle line aside), so every database a supported release
 * runs against already holds that work. Newer entries stay `pending`. An entry
 * whose work code depends on at once may be finalized earlier only through a
 * reasoned exemption, and an exemption lapses once the release carries it.
 *
 * The comparison reads the entry module, not the definitions it imports (a
 * repair or index defined in a shared module). That bound is deliberate:
 * `finalized` work is what `migrate` builds inside the deploy, the path every
 * entry took before lifecycles existed, so a definition changed behind an
 * unchanged entry still runs before the new release serves; at worst the
 * deploy waits for it. Only `pending` work moves after the rollout, and an
 * entry is pending until a promoted release carries it.
 *
 * An index never goes back: `lifecycleRegressions` compares the committed
 * registry of evaluated entries at the base with the branch's.
 */
import { isSameIndexDefinition } from "../apps/api/src/lib/db/required-migration-index";
import {
  indexesBuiltBy,
  type RegisteredEntry,
  type RegisteredIndex,
} from "./online-migration-entry-registry";

export const LIFECYCLE_LINE = /^[ \t]*lifecycle: "(pending|finalized)",\r?\n/mu;

export type LifecycleEntry = { path: string; text: string };

type LifecycleFindingsOptions = {
  entries: readonly LifecycleEntry[];
  /** The entry file at the promoted release, or `undefined` when absent. */
  readAtRelease: (path: string) => string | undefined;
  release: string;
  /** Entry paths finalized before release, with the reason. */
  exemptions: Readonly<Record<string, string>>;
};

const withoutLifecycle = (text: string) => text.replace(LIFECYCLE_LINE, "");

/** The command that drops lapsed exemptions; the autofix job runs it too. */
export const LIFECYCLE_WRITE_COMMAND =
  "bun scripts/check-online-migration-lifecycle.ts --write";

const carriedAtRelease = (
  readAtRelease: LifecycleFindingsOptions["readAtRelease"],
  { path, text }: LifecycleEntry,
) => {
  const released = readAtRelease(path);
  return (
    released !== undefined &&
    withoutLifecycle(released) === withoutLifecycle(text)
  );
};

/**
 * The exemptions the promoted release has made unnecessary: their entry is
 * finalized and ships unchanged in it. Dropping one changes nothing a
 * database runs, so `--write` removes exactly these; every other finding
 * needs a person.
 */
export const lapsedExemptions = ({
  entries,
  readAtRelease,
  exemptions,
}: Omit<LifecycleFindingsOptions, "release">): string[] =>
  entries
    .filter(
      (entry) =>
        exemptions[entry.path] !== undefined &&
        LIFECYCLE_LINE.exec(entry.text)?.[1] === "finalized" &&
        carriedAtRelease(readAtRelease, entry),
    )
    .map(({ path }) => path);

export const lifecycleFindings = ({
  entries,
  readAtRelease,
  release,
  exemptions,
}: LifecycleFindingsOptions): string[] => {
  const findings: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const { path, text } = entry;
    seen.add(path);
    const lifecycle = LIFECYCLE_LINE.exec(text)?.[1];
    if (lifecycle === undefined) {
      findings.push(`${path}: declares no lifecycle`);
      continue;
    }
    const carried = carriedAtRelease(readAtRelease, entry);
    const exemption = exemptions[path];
    if (exemption !== undefined) {
      if (lifecycle !== "finalized") {
        findings.push(
          `${path}: exempted but not finalized; remove the exemption`,
        );
      } else if (carried) {
        findings.push(
          `${path}: ${release} carries this entry; remove its exemption (${LIFECYCLE_WRITE_COMMAND})`,
        );
      } else if (exemption.trim().length < 20) {
        findings.push(`${path}: the exemption must state why`);
      }
      continue;
    }
    if (lifecycle === "finalized" && !carried) {
      findings.push(
        `${path}: finalized, but ${release} does not carry this entry unchanged; keep it pending until a promoted release ships it`,
      );
    }
  }
  for (const path of Object.keys(exemptions)) {
    if (!seen.has(path)) {
      findings.push(`${path}: exempted, but no such entry exists`);
    }
  }
  return findings;
};

type LifecycleRegressionsOptions = {
  /** The entry registry at the merge base. */
  base: readonly RegisteredEntry[];
  /** The branch's entry registry. */
  head: readonly RegisteredEntry[];
};

type FinalizedIndex = { entry: RegisteredEntry; index: RegisteredIndex };

const regressionOf = (
  entry: RegisteredEntry,
  finalized: readonly FinalizedIndex[],
): string | null => {
  const unchanged =
    entry.type === "cutovers"
      ? entry.cutovers.find(({ final, legacy }) =>
          isSameIndexDefinition(final, legacy),
        )
      : undefined;
  if (unchanged !== undefined) {
    return `${entry.id}: the cutover to ${unchanged.final.name} changes no definition; drop it`;
  }
  for (const index of indexesBuiltBy(entry)) {
    // A cutover may rebuild an index a plain entry built, under its name.
    const before = finalized.find(
      (built) =>
        built.index.name === index.name &&
        !(
          entry.type === "cutovers" &&
          built.entry.type === "indexes" &&
          !isSameIndexDefinition(built.index, index)
        ),
    );
    if (before !== undefined) {
      return `${entry.id}: pending, but ${before.entry.id} built ${index.name} and is finalized at the base; a finalized index never becomes pending again, and a changed index takes a new name or a cutover to its new definition`;
    }
  }
  return null;
};

/**
 * An index's lifecycle only moves forward: every database of a supported
 * release holds a finalized index, so one finalized at the base is never
 * pending again, in its own entry or another. The other entry types may
 * return to pending with new work under the same step, a constraint's next
 * definition for example.
 */
export const lifecycleRegressions = ({
  base,
  head,
}: LifecycleRegressionsOptions): string[] => {
  const finalizedEntries = base.filter(
    ({ lifecycle }) => lifecycle === "finalized",
  );
  const finalized = finalizedEntries.flatMap((entry) =>
    indexesBuiltBy(entry).map((index) => ({ entry, index })),
  );
  const finalizedIds = new Set(finalized.map(({ entry }) => entry.id));
  return head
    .filter(({ lifecycle }) => lifecycle === "pending")
    .flatMap((entry) => {
      const regression = finalizedIds.has(entry.id)
        ? `${entry.id}: pending, but finalized at the base; a finalized index entry never becomes pending again, and new work takes a new entry`
        : regressionOf(entry, finalized);
      return regression === null ? [] : [regression];
    });
};
