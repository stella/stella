import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import nodePath from "node:path";

import { repoRelativePath } from "@stll/portable-path";

// Chain-of-custody class guard. A document version is legal evidence: it must
// never be hard-deleted, and its bytes must stay retained under legal hold.
// What withdrawing a version does is tested in delete.db.test.ts. These sweeps
// cover what no single behaviour test can: code nobody has written yet, such as
// a destructive delete or a version read that forgets the tombstone filter.

const API_SRC = nodePath.resolve(import.meta.dir, "../../..");

const isProductionSource = (file: string): boolean =>
  file.endsWith(".ts") &&
  !file.endsWith(".test.ts") &&
  !repoRelativePath(API_SRC, file).startsWith("tests/");

const collectSourceFiles = (dir: string, acc: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = nodePath.join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectSourceFiles(full, acc);
      continue;
    }
    // Dedicated test helpers are forbidden imports for production modules.
    // Like test modules, their cleanup may delete isolated fixture rows.
    if (!isProductionSource(full)) {
      continue;
    }
    acc.push(full);
  }
  return acc;
};

describe("delete-version chain-of-custody guard", () => {
  test("excludes test modules and dedicated helpers while retaining production sources", () => {
    for (const [relative, production] of [
      ["handlers/entities/versions/delete.ts", true],
      ["handlers/entities/versions/delete.test.ts", false],
      ["tests/read-scaling/entity-fixture.ts", false],
      ["lib/read-scaling/entity-fixture.ts", true],
      ["lib/tests/entity-fixture.ts", true],
      ["tests-support/entity-fixture.ts", true],
    ] as const) {
      expect(isProductionSource(nodePath.join(API_SRC, relative))).toBe(
        production,
      );
    }
  });

  test("no production code hard-deletes an entity version", () => {
    const offenders = collectSourceFiles(API_SRC).filter((file) =>
      readFileSync(file, "utf-8").includes("delete(entityVersions)"),
    );

    expect(offenders).toEqual([]);
  });

  test("no relational fields/cellMetadata read is keyed by entityVersionId", () => {
    // Class-1 guard (round 4). A relational `tx.query.{fields,cellMetadata,
    // entityVersionAiSummaries}.find*` cannot join entity_versions inline, so
    // keying one by entityVersionId is the exact TOCTOU shape behind the
    // withdrawn-version content leaks: resolve a live version in one query, then
    // read its content in a SEPARATE query keyed by that id. Such reads must
    // instead fold the content into the entity_versions query (`with:
    // { fields }`) or use a core join carrying `deletedAt IS NULL`. Banning the
    // shape outright makes the leak structurally impossible to reintroduce.
    const RELATIONAL_DEPENDENT_READS = [
      "query.fields.find",
      "query.cellMetadata.find",
      "query.entityVersionAiSummaries.find",
    ];

    const offenders: string[] = [];
    for (const file of collectSourceFiles(API_SRC)) {
      const lines = readFileSync(file, "utf-8").split("\n");
      const rel = repoRelativePath(API_SRC, file);
      for (const [index, line] of lines.entries()) {
        if (!RELATIONAL_DEPENDENT_READS.some((p) => line.includes(p))) {
          continue;
        }
        // A relational `where: { entityVersionId: { ... } }` within the call.
        const window = lines.slice(index, index + 10).join("\n");
        if (window.includes("entityVersionId: {")) {
          offenders.push(`${rel}:${index + 1}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  test("every entityVersions read filters tombstones or is a reviewed exception", () => {
    // Discovery sweep (not an allowlist): enumerate every production read of
    // `entityVersions` and require each one to either carry a `deletedAt`
    // tombstone predicate, or be a reviewed exception justified below. A new
    // read that forgets the filter (the class of the withdrawn-version leak)
    // fails here — the guard finds the query itself, so it cannot be bypassed
    // by adding an unlisted file.

    // Every occurrence of these opens an `entityVersions` read. `deletedAt` must
    // appear within QUERY_WINDOW lines after the match (the where clause).
    const READ_PATTERNS = ["from(entityVersions)", "query.entityVersions."];
    const QUERY_WINDOW = 24;
    const COLUMN_PROJECTION_RE = /deletedAt:\s*(?:true|false)/u;
    // Comments/aliases that justify an exception may sit just above the read.
    const CONTEXT_BEFORE = 8;

    // Reviewed exceptions: reads that legitimately span tombstoned rows. Each is
    // keyed by its path relative to API_SRC; `anchor` is a unique substring of
    // the specific query (so the exemption cannot silently cover a sibling read)
    // and must actually be present (stale entries fail). These are write/GC or
    // metadata-only paths, never content served back to a caller.
    const REVIEWED_EXCEPTIONS: Record<
      string,
      readonly { anchor: string; reason: string }[]
    > = {
      "handlers/entities/delete.ts": [
        {
          anchor: "inArray(entities.id, deletionEntityIds)",
          reason:
            "Whole-entity delete GC: enumerates every version (incl. tombstoned) of the deletion tree to collect S3 file refs to release; sees no field content.",
        },
      ],
      "handlers/workspaces/read-overview-activity.query.ts": [
        {
          anchor: "inArray(entityVersions.id, versionIds)",
          reason:
            "Historical activity target resolution reads only version ID and owning entity ID across tombstones; it never returns withdrawn version content.",
        },
      ],
      "lib/entity-versions/version-utils.ts": [
        {
          anchor: "max(entityVersions.versionNumber)",
          reason:
            "Version-number allocator (nextEntityVersionNumber): MAX(versionNumber) deliberately spans tombstones so a new version never reuses a withdrawn number; reads versionNumber only, no content.",
        },
      ],
      "lib/search/index-entity.ts": [
        {
          anchor: "Include tombstones: a deleted newer version",
          reason:
            "Search provenance needs the newest version ID across tombstones so legacy extracted text cannot be attributed to a promoted older version. The same rows carry each version's reference stamp; the projection drops the tombstoned ones, so no withdrawn version's text is served.",
        },
      ],
      "handlers/entities/finalize-desktop-edit-session.ts": [
        {
          anchor: "editSession.baseVersionId",
          reason:
            "Desktop-edit finalize: reads the base version to merge into a new version. Tombstoning cancels open sessions, so an open session's base is live; write path, not a content read.",
        },
      ],
      "handlers/entities/open-desktop-edit-session.ts": [
        {
          anchor: "existingSession.baseVersionId",
          reason:
            "Session-resume staleness check: reads versionNumber only. The byte-serving chokepoint (readVersionDocxTarget) separately requires deletedAt IS NULL.",
        },
      ],
      "mcp/stella-tools.ts": [
        {
          anchor:
            "A newer tombstone invalidates a legacy extraction's cached provenance.",
          reason:
            "Window-cache provenance reads only the newest version ID across tombstones; matching it to the admitted live current version prevents a rollback from reusing stale extracted text.",
        },
      ],
      "handlers/entities/copy-utils.ts": [
        {
          anchor: "movedVersionRows(sourceWorkspaceId, sourceIds)",
          reason:
            "A move carries every version, tombstones included: its limit check and row lock read exactly the rows the move snapshot carries, as IDs and counts only, and serve no content.",
        },
        {
          anchor:
            "Withdrawn versions count: their rows still name the copied files.",
          reason:
            "A copy whose commit did not answer asks whether its version row exists before its files are deleted; a withdrawn version still names its files. Reads the ID only and serves no content.",
        },
      ],
      "handlers/sharepoint/import-file.ts": [
        {
          anchor:
            "Tombstoned versions included: a deleted copy keeps the item's document.",
          reason:
            "SharePoint link read-repair links an item imported before links existed to the newest version carrying its source, a tombstoned one included, so a re-import adds a version to the same document; it reads IDs, the author and the source record only and serves no content.",
        },
      ],
      "lib/entity-versions/insert-entity-version.ts": [
        {
          anchor: "tombstoned version moves with its tombstone",
          reason:
            "A move carries each version's verification code with it, a tombstoned version's included, so the code keeps resolving to nothing on the target; reads ID and code only under FOR UPDATE.",
        },
      ],
      "mcp/document-tools.ts": [
        {
          anchor: "Provenance fence: include tombstones",
          reason:
            "MCP processing-state provenance reads only the latest version ID across tombstones so a rollback cannot expose stale extracted text.",
        },
      ],
    };

    const toRepoPath = (file: string) => repoRelativePath(API_SRC, file);

    const uncovered: string[] = [];
    const matchedExceptions = new Set<string>();

    for (const file of collectSourceFiles(API_SRC)) {
      const rel = toRepoPath(file);
      const lines = readFileSync(file, "utf-8").split("\n");
      const fileExceptions = REVIEWED_EXCEPTIONS[rel] ?? [];

      for (const [index, line] of lines.entries()) {
        if (!READ_PATTERNS.some((pattern) => line.includes(pattern))) {
          continue;
        }

        // Forward-only window for the tombstone predicate (drizzle's where
        // clause follows `from`/`query`). A `columns: { deletedAt: true }`
        // projection is not a predicate: it selects the tombstone rather than
        // excluding it, so a read that spans tombstones and sorts them out in
        // JavaScript still owes a reviewed exception.
        const guardWindow = lines.slice(index, index + QUERY_WINDOW + 1);
        if (
          guardWindow.some(
            (l) => l.includes("deletedAt") && !COLUMN_PROJECTION_RE.test(l),
          )
        ) {
          continue;
        }

        const contextWindow = lines
          .slice(Math.max(0, index - CONTEXT_BEFORE), index + QUERY_WINDOW + 1)
          .join("\n");
        const exception = fileExceptions.find((e) =>
          contextWindow.includes(e.anchor),
        );
        if (exception) {
          matchedExceptions.add(`${rel}::${exception.anchor}`);
          continue;
        }

        uncovered.push(`${rel}:${index + 1}`);
      }
    }

    // A read with neither a tombstone predicate nor a reviewed exception is a
    // potential withdrawn-version leak.
    expect(uncovered).toEqual([]);

    // No stale exceptions: every declared exception must match a real read.
    const declared = Object.entries(REVIEWED_EXCEPTIONS).flatMap(
      ([rel, entries]) => entries.map((e) => `${rel}::${e.anchor}`),
    );
    const staleExceptions = declared.filter(
      (key) => !matchedExceptions.has(key),
    );
    expect(staleExceptions).toEqual([]);
  });

  test("every entityVersions UPDATE gates on deletedAt or is a reviewed write", () => {
    // Write-side variant of the tombstone class: an UPDATE keyed by a version id
    // whose WHERE lacks a deletedAt predicate can land on a version tombstoned
    // between a pre-read and the write (label/description annotations were this
    // shape). Every `.update(entityVersions)` must carry a deletedAt predicate,
    // or set deletedAt (the tombstone writer itself), or be a reviewed
    // exception. The Class-1 sweep covered content READS; this covers writes.
    const UPDATE_WINDOW = 15;
    const REVIEWED_EXCEPTIONS: Record<
      string,
      { anchor: string; reason: string }
    > = {
      "lib/entity-versions/insert-entity-version.ts": {
        anchor: "verificationCode: null",
        reason:
          "A move clears the codes it just read and locked FOR UPDATE, tombstoned versions included, because each code travels with its version; it touches verificationCode only.",
      },
    };

    const offenders: string[] = [];
    const matchedExceptions = new Set<string>();
    for (const file of collectSourceFiles(API_SRC)) {
      const lines = readFileSync(file, "utf-8").split("\n");
      const rel = repoRelativePath(API_SRC, file);
      for (const [index, line] of lines.entries()) {
        if (!line.includes(".update(entityVersions)")) {
          continue;
        }
        const window = lines.slice(index, index + UPDATE_WINDOW + 1).join("\n");
        // `deletedAt` in the window covers both a WHERE predicate (gated write)
        // and the tombstone writer's own `set({ deletedAt: ... })`.
        if (window.includes("deletedAt")) {
          continue;
        }
        const exception = REVIEWED_EXCEPTIONS[rel];
        if (exception && window.includes(exception.anchor)) {
          matchedExceptions.add(rel);
          continue;
        }
        offenders.push(`${rel}:${index + 1}`);
      }
    }

    expect(offenders).toEqual([]);
    const stale = Object.keys(REVIEWED_EXCEPTIONS).filter(
      (rel) => !matchedExceptions.has(rel),
    );
    expect(stale).toEqual([]);
  });

  test("every entityVersions UPDATE holds its document first", () => {
    // Locks follow document, then version. An UPDATE locks the version row
    // before its feature gate trigger shares the document, so a transaction
    // that updates a version without holding the document deadlocks with one
    // that holds the document and needs the version. Derived values and notes
    // go through `updateEntityVersion`; the other writers are listed with the
    // document lock their transaction takes, and `lockedIn` when a caller
    // takes it. Add a writer to the owner, not to this list.
    const WRITERS: Record<
      string,
      { documentLock: string; lockedIn?: string; updates: number }
    > = {
      "handlers/entities/version-annotation.ts": {
        documentLock: "withAggregateRowQuery({",
        updates: 1,
      },
      "handlers/entities/versions/delete.ts": {
        documentLock: "const lockedEntity = ",
        updates: 1,
      },
      "lib/email/correspondence/create.ts": {
        documentLock: 'aggregate: "entity"',
        updates: 1,
      },
      "lib/entity-versions/insert-entity-version.ts": {
        documentLock: "await validateMoveSource({",
        lockedIn: "handlers/entities/copy-utils.ts",
        updates: 2,
      },
      "lib/entity-versions/update-entity-version.ts": {
        documentLock: "withAggregateLock({",
        updates: 1,
      },
    };
    const VERSION_UPDATE =
      /\.update\(\s*entityVersions\s*\)|UPDATE\s+(?:ONLY\s+)?(?:"?public"?\.)?(?:\$\{entityVersions\}|"?entity_versions\b"?)/giu;

    const writers: Record<string, number> = {};
    const unlocked: string[] = [];
    for (const file of collectSourceFiles(API_SRC)) {
      const source = readFileSync(file, "utf-8");
      const updates = [...source.matchAll(VERSION_UPDATE)];
      const first = updates.at(0);
      if (first === undefined) {
        continue;
      }
      const rel = repoRelativePath(API_SRC, file);
      writers[rel] = updates.length;
      const writer = WRITERS[rel];
      if (writer === undefined) {
        continue;
      }
      const lockedAt =
        writer.lockedIn === undefined
          ? source.slice(0, first.index).indexOf(writer.documentLock)
          : readFileSync(
              nodePath.join(API_SRC, writer.lockedIn),
              "utf-8",
            ).indexOf(writer.documentLock);
      if (lockedAt === -1) {
        unlocked.push(rel);
      }
    }

    expect(writers).toEqual(
      Object.fromEntries(
        Object.entries(WRITERS).map(([file, { updates }]) => [file, updates]),
      ),
    );
    expect(unlocked).toEqual([]);
  });

  test("version writers allocate via MAX(all), never a backward-movable pointer", () => {
    // Class guard: "allocator derived from a pointer that can move backwards".
    // Deriving the next number from current/base version + 1 reuses a
    // tombstoned latest version's number after a delete promotes
    // currentVersionId backward, and entity_versions_entity_number_uidx then
    // rejects the duplicate number. Every writer must allocate via
    // nextEntityVersionNumber (MAX over ALL versions, including tombstoned).
    const utils = readFileSync(
      nodePath.join(API_SRC, "lib/entity-versions/version-utils.ts"),
      "utf-8",
    );
    const allocator = utils.slice(
      utils.indexOf("export const nextEntityVersionNumber"),
      utils.indexOf("export const buildVersionStamp"),
    );
    // The allocator counts tombstoned versions: MAX(versionNumber) with no
    // deletedAt predicate.
    expect(allocator).toContain("max(entityVersions.versionNumber)");
    expect(allocator).not.toContain("deletedAt");

    // No production code allocates a version number from a movable pointer + 1.
    const offenders = collectSourceFiles(API_SRC).filter((file) =>
      readFileSync(file, "utf-8").includes("versionNumber + 1"),
    );
    expect(offenders).toEqual([]);
  });
});
