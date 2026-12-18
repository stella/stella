import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import {
  ancestorsOf,
  type ImportDeclaration,
  isFunctionLike,
  type Node,
  parentMap,
  parseSource,
  type Program,
  type TaggedTemplateExpression,
  walk,
} from "@stll/scripts/src/syntax-tree";

import { MATTER_DERIVED_RECORDS } from "@/api/lib/workspaces/legal-holds/holds";

const SOURCE_ROOTS = {
  src: fileURLToPath(new URL("../../../", import.meta.url)),
  scripts: fileURLToPath(new URL("../../../../scripts/", import.meta.url)),
};
/**
 * Records that can hold data of a matter other than the one a deletion is
 * about. A module's exception never covers them: each delete checks the hold,
 * or carries the kind's `...Held` predicate after its transaction took the
 * organization's hold fence, which a placement waits for.
 */
const DERIVED_RECORD_TABLES: ReadonlySet<string> = new Set(
  Object.keys(MATTER_DERIVED_RECORDS),
);
/** The name the census gives a raw delete whose table is computed. */
const COMPUTED_TABLE = "computedTable";
/** Whether no module exception covers the table's deletions. */
const neverExempt = (name: string): boolean =>
  DERIVED_RECORD_TABLES.has(name) || name === COMPUTED_TABLE;
const PROTECTED_TABLES = new Set([
  ...DERIVED_RECORD_TABLES,
  "organization",
  "workspaces",
  "workspaceContacts",
  "entities",
  "entityVersions",
  "fields",
  "userFiles",
  "contacts",
  "chatThreads",
  "organizationFileObjects",
]);
const PROTECTED_SQL_TABLES = new Map<string, string>([
  ...Object.entries(MATTER_DERIVED_RECORDS).map(
    ([name, { table }]) => [getTableName(table), name] as const,
  ),
  ["organization", "organization"],
  ["workspaces", "workspaces"],
  ["workspace_contacts", "workspaceContacts"],
  ["entities", "entities"],
  ["entity_versions", "entityVersions"],
  ["fields", "fields"],
  ["user_files", "userFiles"],
  ["contacts", "contacts"],
  ["chat_threads", "chatThreads"],
  ["organization_file_objects", "organizationFileObjects"],
]);
const STORAGE_DELETIONS = new Set([
  "deleteOrganizationFileWithSignal",
  "deleteOrganizationFilesWithSignal",
  "deleteS3Keys",
  "deleteS3Objects",
  "deleteS3ObjectWithSignal",
  "deleteCorpusS3ObjectOnce",
  "deleteObject",
  "deleteObjects",
]);
const HOLD_CHECKS = new Set([
  "heldContactIds",
  "requireNoHold",
  "heldMatterIdsForAccount",
]);
/** The calls that take the fence without checking a target. */
const HOLD_FENCES = new Set([
  "lockLegalHoldOrganization",
  "lockOrganizationForWholeOrganizationWork",
  "shareLegalHoldFences",
]);
// Each entry names the concrete ownership boundary that permits this module's
// deletions. The reverse census removes exceptions when their call sites vanish.
const EXCEPTIONS = new Map([
  [
    "scripts/backfill-organization-file-usage.helpers.ts",
    "The repair removes stale usage projections only; source files and matter evidence remain intact.",
  ],
  [
    "scripts/seed-dev.ts",
    "Development fixture replacement operates only on disposable seeded data outside production request paths.",
  ],
  [
    "lib/organization-storage-teardown.ts",
    "Organization teardown is reached only after its transaction has excluded active holds and recorded retained storage.",
  ],
  [
    "lib/workflow-queue.ts",
    "Workflow field replacement removes run-owned transient outputs before atomically writing their successor values.",
  ],
  [
    "lib/fields/write-field.ts",
    "Manual field writes atomically replace a derived field value; legal holds retain the source entity versions and files.",
  ],
  [
    "lib/files/delete-organization-file.ts",
    "Canonical file deletion owner performs its legal-hold check in the surrounding transaction callback.",
  ],
  [
    "lib/files/organization-file-usage.ts",
    "Usage reconciliation deletes stale projection rows only and never deletes the source file object.",
  ],
  [
    "handlers/chat/send-message-side-effects.ts",
    "Failed-send rollback deletes only a newly created empty thread identified by its private rollback token.",
  ],
  [
    "handlers/chat/upload-files.ts",
    "Upload rollback delegates persistent-object removal to the guarded organization-file deletion owner.",
  ],
  [
    "handlers/entities/copy.ts",
    "Failed-copy rollback delegates object removal to guarded file deletion after the copy transaction aborts.",
  ],
  [
    "scripts/backfill-image-thumbnails.ts",
    "Obsolete thumbnail cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/library/source-upload.ts",
    "Internal library source objects are organization-wide reference books, not matter evidence subject to litigation holds.",
  ],
  [
    "lib/account-deletion-steps.ts",
    "The account deletion caller computes heldMatterIdsForAccount inside the same transaction and passes retained matter ids to selective erasure; held sources are excluded from row and storage cleanup.",
  ],
  [
    "handlers/uploads/delete.ts",
    "Deletes only tmpUploadKeys and legacyTmpUploadKey staging objects; persistent matter and entity copies have separate final keys.",
  ],
  [
    "handlers/uploads/update.ts",
    "Failed upload replacement deletes only tmpUploadKeys and legacyTmpUploadKey staging objects, before publication as persistent matter content.",
  ],
  [
    "handlers/contacts/extract-procuracao.ts",
    "Deletes the one-use extraction staging upload after extracted output is finalized; persistent matter content has separate final keys.",
  ],
  [
    "lib/s3.ts",
    "Raw transport primitive; tenant callers use the guarded organization-file deletion owner; corpus objects are public-law data.",
  ],
  [
    "lib/files/utils.ts",
    "Both batch deletion adapters delegate to the guarded organization-file deletion owner.",
  ],
  [
    "lib/files/organization-file-usage-reconcile.ts",
    "Abandoned reservation cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/email/inbound/ses.ts",
    "Deletes consumed SES staging envelopes, before any matter-owned entity exists; retained matter copies use separate object keys.",
  ],
  [
    "lib/legal-search/corpus-storage.ts",
    "Deletes public legal-corpus objects, which have no tenant matter or entity ownership.",
  ],
  [
    "lib/legal-search/corpus-address-holds.ts",
    "Deletes public legal-corpus packs, which have no tenant matter or entity ownership.",
  ],
  [
    "lib/legal-search/raw-source-storage.ts",
    "Deletes public legal-corpus raw sources, which have no tenant matter or entity ownership.",
  ],
  [
    "lib/health/readiness.ts",
    "Deletes only the dedicated RAW_SOURCE_READINESS_KEY health probe object.",
  ],
  [
    "lib/account-export/queue.ts",
    "Deletes generated account-export archives, not the retained matter sources from which they were generated.",
  ],
  [
    "handlers/style-sets/storage.ts",
    "Style package rollback and replacement delegate to the guarded organization-file deletion owner.",
  ],
  [
    "lib/billing/seller-logo/storage.ts",
    "Prunes an issuer profile's replaced or removed logo images: organization settings, not matter content a hold retains.",
  ],
  [
    "handlers/workspaces/duplicate.ts",
    "Failed duplicate object cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "handlers/entities/publish-folio-collab-version.ts",
    "Failed publication object cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "handlers/entities/upload.ts",
    "Failed upload object cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "handlers/entities/checkpoint-folio-collab-room.ts",
    "Failed checkpoint object cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "handlers/entities/finalize-desktop-edit-session.ts",
    "Failed edit object cleanup delegates to the guarded organization-file deletion owner; local filesystem fallback removes unpublished temporary objects.",
  ],
  [
    "handlers/entities/copy-utils.ts",
    "Failed copy object cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "handlers/chat/fork/create.ts",
    "Failed fork object cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/folio-collab-rooms.ts",
    "Failed collaboration snapshot cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/uploads/file-comparison/sweep.ts",
    "Expired comparison staging object cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/uploads/promote-tmp-object.ts",
    "Failed promotion object cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/entities/create-from-buffer.ts",
    "Failed document writer cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/entity-versions/create-entity-version-from-buffer.ts",
    "Failed version writer cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/templates/create-template.ts",
    "Failed template writer cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/style-set-package-cleanup-queue.ts",
    "Style package cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/file-derivative-queue.ts",
    "Derivative cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/buffer-intent-reconciliation.ts",
    "Unpublished writer-intent cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/account-deletion-cleanup-queue.ts",
    "Durable cleanup runs only for keys recorded by the hold-filtered account erasure transaction; deletion delegates to the guarded file owner.",
  ],
  [
    "lib/entities/deletion-cleanup-request.ts",
    "Durable cleanup runs only for keys recorded by the guarded entity deletion transaction; deletion delegates to the guarded file owner.",
  ],
  [
    "lib/scheduler/tasks/template-deletion-cleanup.ts",
    "Durable template cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "mcp/file-comparison-run.ts",
    "Comparison staging object cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "handlers/reports/report-export-queue.ts",
    "Deletes a generated report export its writer left unpublished (exports/ keys), not the retained matter sources it was generated from; the key has no organization prefix, so no hold applies.",
  ],
]);

// A computed table can be any table, the derived records included, so a
// module's exception above never covers one; each is named here.
const COMPUTED_TABLE_EXCEPTIONS = new Map([
  [
    "lib/review-organization/reset-scope.ts",
    "The review organization's reset is refused while any legal hold is active, before it removes the first table's rows.",
  ],
]);

// A module here deletes derived records in a transaction its caller opened
// and fenced. It still needs the kind's `...Held` predicate.
const CALLER_FENCED = new Map([
  [
    "lib/account-deletion-steps.ts",
    "The account deletion takes every fence of the member's organizations in heldMatterIdsForAccount before its first step.",
  ],
  [
    "lib/workspaces/legal-holds/matter-derived-records.ts",
    "Builds the statements only; the matter teardown and the deletion finish run them after lockLegalHoldOrganization.",
  ],
]);

type Deletion = {
  location: string;
  guarded: boolean;
  /** Whether it excludes held rows, but no fence precedes it here. */
  unfenced: boolean;
  /** Whether a module's exception may cover the deletion. */
  exemptible: boolean;
};

type DeletionCensus = { deletions: Deletion[] };

/** Each named import's local name and the export it names. */
const namedImports = (
  statement: ImportDeclaration,
): { local: string; imported: string }[] =>
  statement.specifiers.flatMap((specifier) =>
    specifier.type === "ImportSpecifier"
      ? [
          {
            local: specifier.local.name,
            imported:
              specifier.imported.type === "Identifier"
                ? specifier.imported.name
                : specifier.imported.value,
          },
        ]
      : [],
  );

const topLevelImports = (program: Program): ImportDeclaration[] =>
  program.body.filter((statement) => statement.type === "ImportDeclaration");

const censusSource = (
  source: string,
  fileName = "census.ts",
): DeletionCensus => {
  const { program, locate } = parseSource(fileName, source);
  const parents = parentMap(program);
  const imports = new Map<string, string>();
  const ownerChecks = new Set<string>();
  const fenceCalls = new Set<string>();
  const heldPredicates = new Set<string>();
  for (const statement of topLevelImports(program)) {
    for (const { local, imported } of namedImports(statement)) {
      imports.set(local, imported);
      if (
        statement.source.value.includes("/legal-holds/") &&
        HOLD_CHECKS.has(imported)
      ) {
        ownerChecks.add(local);
      }
      if (
        statement.source.value.includes("/legal-holds/") &&
        HOLD_FENCES.has(imported)
      ) {
        fenceCalls.add(local);
      }
      if (
        statement.source.value.includes("/legal-holds/") &&
        imported.endsWith("Held")
      ) {
        heldPredicates.add(local);
      }
    }
  }
  const canonicalName = (expression: Node): string | undefined => {
    const node =
      expression.type === "ChainExpression"
        ? expression.expression
        : expression;
    if (node.type === "Identifier") {
      return imports.get(node.name) ?? node.name;
    }
    if (node.type === "MemberExpression" && !node.computed) {
      return node.property.type === "PrivateIdentifier"
        ? `#${node.property.name}`
        : node.property.name;
    }
    return undefined;
  };
  const guardOwners = new Set<Node>();
  /** Where each transaction first takes a hold fence. */
  const fencedFrom = new Map<Node, number>();
  const transactionOwner = (node: Node): Node => {
    let nearestFunction: Node | undefined;
    for (const current of ancestorsOf(node, parents)) {
      // Its `prepare` and `run` are callbacks of one transaction.
      if (
        current.type === "CallExpression" &&
        canonicalName(current.callee) === "withSkipLockedBatch"
      ) {
        return current;
      }
      if (!isFunctionLike(current)) {
        continue;
      }
      nearestFunction ??= current;
      const parent = parents.get(current);
      if (
        (current.type === "ArrowFunctionExpression" ||
          current.type === "FunctionExpression") &&
        parent?.type === "CallExpression" &&
        parent.arguments.includes(current) &&
        ["safeDb", "transaction", "withAggregateTransaction"].includes(
          canonicalName(parent.callee) ?? "",
        )
      ) {
        return current;
      }
    }
    return nearestFunction ?? program;
  };
  walk(program, (node) => {
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      ownerChecks.has(node.callee.name)
    ) {
      guardOwners.add(transactionOwner(node));
    }
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      fenceCalls.has(node.callee.name)
    ) {
      const owner = transactionOwner(node);
      fencedFrom.set(
        owner,
        Math.min(node.start, fencedFrom.get(owner) ?? node.start),
      );
    }
  });
  /** Whether the delete's own `.where(...)` is narrowed by `not(...Held)`. */
  const excludesHeldRows = (deletion: Node): boolean => {
    const member = parents.get(deletion);
    const where = member && parents.get(member);
    if (
      member?.type !== "MemberExpression" ||
      canonicalName(member) !== "where" ||
      where?.type !== "CallExpression"
    ) {
      return false;
    }
    const excluded = new Set<string>();
    walk(where, (node) => {
      const held =
        node.type === "CallExpression" && canonicalName(node.callee) === "not"
          ? node.arguments.at(0)
          : undefined;
      if (held?.type === "Identifier") {
        excluded.add(held.name);
      }
    });
    return [...excluded].some((name) => heldPredicates.has(name));
  };
  /** Whether a raw delete's own statement says `NOT ${...Held}`. */
  const statementExcludesHeldRows = ({ quasi }: TaggedTemplateExpression) =>
    quasi.expressions.some((expression, index) => {
      const predicate =
        expression.type === "CallExpression" ? expression.callee : expression;
      return (
        /\bNOT\s+$/iu.test(quasi.quasis[index]?.value.raw ?? "") &&
        predicate.type === "Identifier" &&
        heldPredicates.has(predicate.name)
      );
    });
  const deletions: Deletion[] = [];
  const recordDeletion = (node: Node, name: string): void => {
    const owner = transactionOwner(node);
    const checked = guardOwners.has(owner);
    const excludesHeld =
      neverExempt(name) &&
      (node.type === "TaggedTemplateExpression"
        ? statementExcludesHeldRows(node)
        : excludesHeldRows(node));
    const fenced = (fencedFrom.get(owner) ?? node.start) < node.start;
    deletions.push({
      location: `${locate(node.start).line}:${name}`,
      guarded: checked || (excludesHeld && fenced),
      unfenced: !checked && excludesHeld && !fenced,
      exemptible: !neverExempt(name),
    });
  };
  walk(program, (node) => {
    if (node.type === "CallExpression") {
      const { callee } = node;
      const name = canonicalName(callee);
      const argument = node.arguments.at(0);
      const table = argument && canonicalName(argument);
      const tableDeletion =
        name === "delete" && table !== undefined && PROTECTED_TABLES.has(table);
      const storageDeletion = name !== undefined && STORAGE_DELETIONS.has(name);
      const sdkDeletion =
        name === "send" &&
        argument?.type === "NewExpression" &&
        ["DeleteObjectCommand", "DeleteObjectsCommand"].includes(
          canonicalName(argument.callee) ?? "",
        );
      const bunStorageDeletion =
        name === "delete" &&
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.object.type === "CallExpression" &&
        canonicalName(callee.object.callee) === "getS3";
      if (
        tableDeletion ||
        storageDeletion ||
        sdkDeletion ||
        bunStorageDeletion
      ) {
        recordDeletion(node, tableDeletion ? table : name);
      }
    }
    if (
      node.type === "TaggedTemplateExpression" &&
      canonicalName(node.tag) === "sql"
    ) {
      const raw = source.slice(node.quasi.start, node.quasi.end);
      for (const [, table = ""] of raw.matchAll(
        /\bDELETE\s+FROM\s+(?:public\.)?["']?([a-z_]+)/giu,
      )) {
        const canonicalTable = PROTECTED_SQL_TABLES.get(table);
        if (canonicalTable) {
          recordDeletion(node, canonicalTable);
        }
      }
      for (const [index, expression] of node.quasi.expressions.entries()) {
        const text = node.quasi.quasis[index]?.value.raw ?? "";
        if (!/\bDELETE\s+FROM\s+$/iu.test(text)) {
          continue;
        }
        const table = canonicalName(expression);
        if (table !== undefined && PROTECTED_TABLES.has(table)) {
          recordDeletion(node, table);
        } else if (expression.type !== "Identifier") {
          recordDeletion(node, COMPUTED_TABLE);
        }
      }
    }
  });
  return { deletions };
};

/** Local names a module imports `name` under from a matching module. */
const importedAs = (
  program: Program,
  module: string,
  name: string,
): Set<string> =>
  new Set(
    topLevelImports(program)
      .filter((statement) => statement.source.value.includes(module))
      .flatMap(namedImports)
      .filter(({ imported }) => imported === name)
      .map(({ local }) => local),
  );

const mapsHoldRefusal = (source: string, fileName = "refusal-census.ts") => {
  const { program } = parseSource(fileName, source);
  const mappers = importedAs(
    program,
    "/legal-holds/refusal",
    "legalHoldRefusal",
  );
  let called = false;
  walk(program, (node) => {
    called ||=
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      mappers.has(node.callee.name);
  });
  return called;
};

const handlesLegalHoldActiveError = (
  source: string,
  fileName = "hold-error-census.ts",
) => {
  const { program } = parseSource(fileName, source);
  const errorNames = importedAs(
    program,
    "/legal-holds/errors",
    "LegalHoldActiveError",
  );
  let handled = false;
  walk(program, (node) => {
    handled ||=
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property.type === "Identifier" &&
      node.callee.property.name === "is" &&
      node.callee.object.type === "Identifier" &&
      errorNames.has(node.callee.object.name);
  });
  return handled;
};

/**
 * Whether a module's text can hold a deletion the census records: a
 * `.delete(` call, raw `DELETE FROM` SQL, or a storage deletion by name.
 * Every recorded site contains one of these, so a module without any is
 * skipped before it is parsed.
 */
const mayDelete = (source: string): boolean =>
  source.includes(".delete(") ||
  /\bDELETE\s+FROM\b/iu.test(source) ||
  [...STORAGE_DELETIONS, "DeleteObjectCommand", "DeleteObjectsCommand"].some(
    (name) => source.includes(name),
  );

const uncoveredModule = (path: string, source: string): string[] => {
  const excepted = EXCEPTIONS.has(path);
  const computedExcepted = COMPUTED_TABLE_EXCEPTIONS.has(path);
  const callerFenced = CALLER_FENCED.has(path);
  return censusSource(source, path)
    .deletions.filter(
      ({ exemptible, guarded, location, unfenced }) =>
        !guarded &&
        !(callerFenced && unfenced) &&
        !(excepted && exemptible) &&
        !(computedExcepted && location.endsWith(`:${COMPUTED_TABLE}`)),
    )
    .map(({ location }) => `${path}:${location}`);
};

// Test modules and isolated fixture helpers own disposable test databases;
// production script modules remain in the census alongside application code.
const isProductionSource = (path: string): boolean =>
  !path.endsWith(".test.ts") &&
  !path.endsWith(".test.tsx") &&
  !path.startsWith("tests/") &&
  !path.includes("/__fixtures__/") &&
  !path.startsWith("__fixtures__/");

describe("legal hold deletion path census", () => {
  test("a deletion refusal must use the shared legal-hold mapping", () => {
    const plainRefusal = `
      import { LegalHoldActiveError as HoldError } from "@/api/lib/workspaces/legal-holds/errors";
      import { HandlerError } from "@/api/lib/errors/tagged-errors";
      export const refuse = (result) => {
        if (HoldError.is(result.error)) {
          return Result.err(new HandlerError({ status: 409, message: result.error.message }));
        }
      };
    `;
    expect(handlesLegalHoldActiveError(plainRefusal)).toBe(true);
    expect(mapsHoldRefusal(plainRefusal)).toBe(false);
    expect(
      mapsHoldRefusal(`
        import { legalHoldRefusal as mapRefusal } from "@/api/lib/workspaces/legal-holds/refusal";
        ${plainRefusal}
        export const mapped = (result) => Result.err(mapRefusal(result.error));
      `),
    ).toBe(true);
  });

  test("every module handling a legal-hold refusal uses the shared mapping", async () => {
    const uncovered: string[] = [];
    for await (const relativePath of new Glob("handlers/**/*.{ts,tsx}").scan({
      cwd: SOURCE_ROOTS.src,
    })) {
      if (!isProductionSource(relativePath)) {
        continue;
      }
      const source = await Bun.file(
        nodePath.join(SOURCE_ROOTS.src, relativePath),
      ).text();
      if (
        handlesLegalHoldActiveError(source, relativePath) &&
        !mapsHoldRefusal(source, relativePath)
      ) {
        uncovered.push(relativePath);
      }
    }
    expect(uncovered, uncovered.join("\n")).toEqual([]);
  });

  test("rejects unguarded row and storage deletion fixtures, including imported aliases", () => {
    const source = `
      import { entities as documents } from "@/api/db/schema";
      import { deleteOrganizationFileWithSignal as eraseObject } from "@/api/lib/files/delete-organization-file";
      await tx.delete(documents).where(eq(documents.id, id));
      await eraseObject(key, signal);
    `;
    expect(censusSource(source).deletions).toHaveLength(2);
    expect(uncoveredModule("handlers/fixture/delete.ts", source)).toHaveLength(
      2,
    );
    expect(
      uncoveredModule("scripts/unguarded-cleanup.ts", source),
    ).toHaveLength(2);
    expect(
      uncoveredModule(
        "handlers/fixture/delete.ts",
        `
      import { requireNoHold as checkHold } from "@/api/lib/workspaces/legal-holds/holds";
      await checkHold({ tx, organizationId, target });
      ${source}
    `,
      ),
    ).toEqual([]);
  });

  test("comments and unused imports cannot satisfy a hold check", () => {
    const source = `
      import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
      // requireNoHold({ tx, organizationId, target });
      await tx.delete(contacts);
    `;
    expect(uncoveredModule("handlers/fixture/delete.ts", source)).toHaveLength(
      1,
    );
    expect(
      uncoveredModule(
        "handlers/fixture/delete.ts",
        `
      import { requireNoHold } from "@/api/lib/unrelated-module";
      await requireNoHold();
      await tx.delete(contacts);
    `,
      ),
    ).toHaveLength(1);
  });

  test("a guard in one transaction does not cover a second delete call", () => {
    const source = `
      import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
      await safeDb(async (tx) => {
        await requireNoHold({ tx, organizationId, target });
        await tx.delete(contacts);
      });
      await safeDb(async (tx) => {
        await tx.delete(workspaceContacts);
      });
    `;
    const census = censusSource(source);
    expect(census.deletions.map(({ guarded }) => guarded)).toEqual([
      true,
      false,
    ]);
    expect(uncoveredModule("handlers/fixture/delete.ts", source)).toHaveLength(
      1,
    );
  });

  test("raw DELETE FROM calls require a hold check", () => {
    const source =
      "await tx.execute(sql`DELETE FROM workspace_contacts WHERE id = " +
      "$" +
      "{id}`);";
    expect(censusSource(source).deletions).toEqual([
      {
        location: "1:workspaceContacts",
        guarded: false,
        unfenced: false,
        exemptible: true,
      },
    ]);
    expect(uncoveredModule("handlers/fixture/raw-delete.ts", source)).toEqual([
      "handlers/fixture/raw-delete.ts:1:workspaceContacts",
    ]);
  });

  test("a derived record's delete checks the hold or excludes held rows, even in an excepted module", () => {
    const teardown = "lib/organization-storage-teardown.ts";
    expect(EXCEPTIONS.has(teardown)).toBe(true);
    const imports =
      'import { aiMemoryHeld as held, shareLegalHoldFences as fence } from "@/api/lib/workspaces/legal-holds/holds"; await fence({ tx, organizationIds });';
    for (const [statement, uncovered] of [
      ["tx.delete(aiMemories).where(and(drawsOn, not(held)))", []],
      ["tx.delete(aiMemories).where(drawsOn)", [`${teardown}:2:aiMemories`]],
      // The rows a hold retains are the ones this would take.
      [
        "tx.delete(aiMemories).where(and(drawsOn, held))",
        [`${teardown}:2:aiMemories`],
      ],
      [
        "tx.execute(sql`DELETE FROM docx_suggestions`)",
        [`${teardown}:2:docxSuggestions`],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${aiMemories} WHERE \${drawsOn}\`)`,
        [`${teardown}:2:aiMemories`],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${aiMemories} WHERE \${drawsOn} AND NOT \${held}\`)`,
        [],
      ],
      // A computed table can be any of them.
      [
        `tx.execute(sql\`DELETE FROM \${record.table} WHERE \${drawsOn}\`)`,
        [`${teardown}:2:computedTable`],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${record.table} WHERE \${held(record)}\`)`,
        [`${teardown}:2:computedTable`],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${record.table} WHERE NOT \${held(record)}\`)`,
        [],
      ],
    ] as const) {
      expect(
        uncoveredModule(teardown, `${imports}\nawait ${statement};`),
      ).toEqual([...uncovered]);
    }
  });

  test("a derived record's delete comes after the fence, in the same transaction", () => {
    const path = "lib/scheduler/tasks/fixture.ts";
    const remove = "await tx.delete(aiMemories).where(not(aiMemoryHeld));";
    const fence = "await shareLegalHoldFences({ tx, organizationIds });";
    const inTransaction = (body: string) =>
      `await withAggregateTransaction(db, async (tx) => { ${body} });`;
    for (const [body, uncovered] of [
      [inTransaction(`${fence} ${remove}`), []],
      [inTransaction(remove), [`${path}:2:aiMemories`]],
      [inTransaction(`${remove} ${fence}`), [`${path}:2:aiMemories`]],
      [
        `${inTransaction(fence)} ${inTransaction(remove)}`,
        [`${path}:2:aiMemories`],
      ],
      [
        `await withSkipLockedBatch({ prepare: async (tx) => { ${fence} }, run: async (tx) => { ${remove} } });`,
        [],
      ],
      [
        `await withSkipLockedBatch({ run: async (tx) => { ${remove} } });`,
        [`${path}:2:aiMemories`],
      ],
    ] as const) {
      expect(
        uncoveredModule(
          path,
          `import { aiMemoryHeld, shareLegalHoldFences } from "@/api/lib/workspaces/legal-holds/holds";\n${body}`,
        ),
        body,
      ).toEqual([...uncovered]);
    }
  });

  // timeout: the census parses every production module in the API and worker trees.
  test("every production deletion module checks holds or names its guarded boundary", async () => {
    const uncovered: string[] = [];
    const exercisedExceptions = new Set<string>();
    const computedTableModules = new Set<string>();
    const callerFencedModules = new Set<string>();
    for (const [root, directory] of Object.entries(SOURCE_ROOTS)) {
      for await (const relativePath of new Glob("**/*.{ts,tsx}").scan({
        cwd: directory,
      })) {
        if (!isProductionSource(relativePath)) {
          continue;
        }
        const path = root === "src" ? relativePath : `${root}/${relativePath}`;
        const source = await Bun.file(
          nodePath.join(directory, relativePath),
        ).text();
        if (!mayDelete(source)) {
          continue;
        }
        const census = censusSource(source, relativePath);
        if (census.deletions.length > 0 && EXCEPTIONS.has(path)) {
          exercisedExceptions.add(path);
        }
        if (
          census.deletions.some(
            ({ guarded, location, unfenced }) =>
              !guarded && !unfenced && location.endsWith(`:${COMPUTED_TABLE}`),
          )
        ) {
          computedTableModules.add(path);
        }
        if (
          CALLER_FENCED.has(path) &&
          census.deletions.some(({ unfenced }) => unfenced)
        ) {
          callerFencedModules.add(path);
        }
        uncovered.push(...uncoveredModule(path, source));
      }
    }
    expect(uncovered, uncovered.join("\n")).toEqual([]);
    expect([...EXCEPTIONS.keys()].toSorted()).toEqual(
      [...exercisedExceptions].toSorted(),
    );
    expect([...COMPUTED_TABLE_EXCEPTIONS.keys()]).toEqual([
      ...computedTableModules,
    ]);
    expect([...CALLER_FENCED.keys()].toSorted()).toEqual(
      [...callerFencedModules].toSorted(),
    );
    for (const reason of [...EXCEPTIONS.values(), ...CALLER_FENCED.values()]) {
      expect(reason.trim().length).toBeGreaterThan(30);
    }
  }, 15_000);
});
