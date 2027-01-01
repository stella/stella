import { panic } from "better-result";
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { getColumnTable, getTableName, is, SQL } from "drizzle-orm";
import { getTableConfig, PgColumn, PgTable } from "drizzle-orm/pg-core";
import { readFileSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import {
  ancestorsOf,
  type CallExpression,
  type ImportDeclaration,
  isFunctionLike,
  type Node,
  parentMap,
  parseSource,
  type Program,
  type TemplateLiteral,
  walk,
} from "@stll/scripts/src/syntax-tree";

import * as agentAuthSchema from "@/api/db/agent-auth-schema";
import * as authSchema from "@/api/db/auth-schema";
import * as schema from "@/api/db/schema";
import type { IsOfChat } from "@/api/lib/account-deletion-steps";
import * as holdRules from "@/api/lib/workspaces/legal-holds/holds";
import { readLegalHoldReads } from "@/api/tests/pglite-schema";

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
  Object.keys(holdRules.MATTER_DERIVED_RECORDS),
);
/** The name the census gives a row deletion whose table it cannot name. */
const COMPUTED_TABLE = "computedTable";
/** Whether no module exception covers the table's deletions. */
const neverExempt = (name: string): boolean =>
  DERIVED_RECORD_TABLES.has(name) || name === COMPUTED_TABLE;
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

/** Every table's SQL name, by the name its schema module exports it under. */
const TABLES = new Map<string, string>(
  Object.entries({ ...agentAuthSchema, ...authSchema, ...schema }).flatMap(
    ([name, value]) =>
      is(value, PgTable) ? [[name, getTableName(value)] as const] : [],
  ),
);
const TABLE_BY_SQL_NAME = new Map(
  [...TABLES].map(([name, sqlName]) => [sqlName, name] as const),
);
const tableNamed = (sqlName: string): string =>
  TABLE_BY_SQL_NAME.get(sqlName) ?? panic(`No schema table is ${sqlName}`);

/** The tables the hold rules read: in their module and in the database. */
const holdRuleTables = (): string[] => {
  const { program } = parseSource(
    "holds.ts",
    readFileSync(new URL("holds.ts", import.meta.url), "utf-8"),
  );
  return [
    ...topLevelImports(program)
      .filter(({ source }) => source.value.startsWith("@/api/db/"))
      .flatMap(namedImports)
      .flatMap(({ imported }) => (TABLES.has(imported) ? [imported] : [])),
    ...readLegalHoldReads().flatMap((statement) =>
      [...statement.matchAll(/\b(?:FROM|JOIN)\s+public\.([a-z_]+)/gu)].map(
        ([, sqlName = ""]) => tableNamed(sqlName),
      ),
    ),
  ];
};

/** Rows a hold retains although no rule reads their table. */
const RETAINED_THROUGH_OTHERS = ["contacts", "organizationFileObjects"];

const PROTECTED_TABLES: ReadonlySet<string> = new Set([
  ...DERIVED_RECORD_TABLES,
  ...holdRuleTables(),
  ...RETAINED_THROUGH_OTHERS,
]);

const columnKey = (column: PgColumn): string =>
  JSON.stringify([getTableName(getColumnTable(column)), column.name]);

/**
 * The tables whose every row is a chat or belongs to one, as `IsOfChat` says
 * for the types: a column that is never null and holds a chat's id. The keys
 * say which columns do, each leading to `chat_threads.id`, through another
 * table's key or directly.
 */
const chatOwnedTables = (): string[] => {
  const tables = Object.entries(schema).flatMap(([name, value]) =>
    is(value, PgTable) ? [{ ...getTableConfig(value), name }] : [],
  );
  const links = tables
    .flatMap(({ foreignKeys }) => foreignKeys)
    .flatMap((key) => {
      const { columns, foreignColumns } = key.reference();
      return columns.map((column, index) => ({
        from: columnKey(column),
        to: columnKey(
          foreignColumns.at(index) ?? panic("A key pairs its columns"),
        ),
      }));
    });
  const ofChat = new Set([columnKey(schema.chatThreads.id)]);
  let known = 0;
  while (known !== ofChat.size) {
    known = ofChat.size;
    for (const { from, to } of links) {
      if (ofChat.has(to)) {
        ofChat.add(from);
      }
    }
  }
  return tables.flatMap(({ columns, name }) =>
    columns.some((column) => column.notNull && ofChat.has(columnKey(column)))
      ? [name]
      : [],
  );
};
const CHAT_OWNED_TABLES: ReadonlySet<string> = new Set(chatOwnedTables());

type SchemaTables = {
  [
    Name in keyof typeof schema as (typeof schema)[Name] extends PgTable
      ? Name
      : never
  ]: (typeof schema)[Name];
};
type TableOfChat = {
  [Name in keyof SchemaTables]: SchemaTables[Name] extends PgTable
    ? IsOfChat<SchemaTables[Name]> extends true
      ? Name
      : never
    : never;
}[keyof SchemaTables];
/** What `IsOfChat` answers: the compiler refuses a table too many or too few. */
const CHAT_OWNED_BY_TYPE = {
  chatCommandReceipts: true,
  chatLimitReminders: true,
  chatMessageRevisions: true,
  chatMessageRewrites: true,
  chatMessageSearchDocuments: true,
  chatMessages: true,
  chatPlaceholderOrigins: true,
  chatQueueHolds: true,
  chatKeptQueuedMessages: true,
  chatQueuedMessages: true,
  chatSecrets: true,
  chatSubagentRuns: true,
  chatThreadCompactions: true,
  chatThreadNames: true,
  chatThreadPlaceholders: true,
  chatThreadReaderStates: true,
  chatThreadSearchDocuments: true,
  chatThreadSearchPreviewPassages: true,
  chatThreadShares: true,
  chatThreads: true,
  chatTurns: true,
  chatWaitingCallInputs: true,
  fileChatThreads: true,
  outboundActions: true,
  templateChatThreads: true,
  userFiles: true,
} as const satisfies Record<TableOfChat, true>;
/** Tables whose key leads to a chat although the column has no id type. */
const CHAT_OWNED_BY_KEY_ALONE = [
  "chatLocalRunStepContents",
  "desktopRunnerFolderRestores",
];

/** The tables whose columns a rule reads from the statement it stands in. */
const columnTables = (chunk: unknown): string[] => {
  if (is(chunk, SQL)) {
    return chunk.queryChunks.flatMap(columnTables);
  }
  return is(chunk, PgColumn)
    ? [tableNamed(getTableName(getColumnTable(chunk)))]
    : [];
};

/** The table each exported `...Held` predicate is a condition on. */
const HELD_PREDICATE_TABLES = new Map(
  Object.entries(holdRules).flatMap(([name, rule]) => {
    if (!is(rule, SQL)) {
      return [];
    }
    const [table, ...others] = new Set(
      columnTables(rule).filter((read) => read !== "legalHolds"),
    );
    return table === undefined || others.length > 0
      ? panic(`${name} is a condition on one table`)
      : [[name, table] as const];
  }),
);
/** The predicate of a record kind, called with the kind it deletes. */
const HELD_PREDICATE_OF_RECORD = "matterDerivedRecordHeld";

/**
 * A row deletion's table in SQL text: a bare or quoted name, in the public
 * schema if it names one. Anything else leaves `name` out, and what follows
 * the match tells a table interpolated there from one the census cannot read.
 */
const RAW_DELETE =
  /\bDELETE\s+FROM\b(?:\s+ONLY\b)?\s*(?:(?:"public"|public)\s*\.\s*)?(?:"(?<quoted>[^"]+)"|(?<plain>[a-z_]\w*))?(?<qualified>\s*\.)?/giu;
/** The receivers that run statements, where a delete is never a collection's. */
const DATABASE_HANDLE = /^(?:tx|db|trx|database|transaction)$|(?:Db|Tx)$/u;

const STORAGE_DELETIONS = new Set([
  "deleteOrganizationFileWithSignal",
  "deleteOrganizationFilesWithSignal",
  "deleteUnheldOrganizationFiles",
  "deleteS3Keys",
  "deleteS3Objects",
  "deleteS3ObjectWithSignal",
  "deleteCorpusS3ObjectOnce",
  "deletePublishedUploadCopy",
  "deleteObject",
  "deleteObjects",
]);
/**
 * The calls that delete an object without asking a hold. No exception of a
 * module covers one: a matter's object goes through the checked owner
 * (`delete-organization-file.ts`), and the modules that may not are below.
 */
const UNCHECKED_STORAGE_DELETIONS: ReadonlySet<string> = new Set([
  "deleteS3ObjectWithSignal",
  "deleteCorpusS3ObjectOnce",
  "deletePublishedUploadCopy",
]);
/** The name the census gives a delete on the storage client itself. */
const STORAGE_CLIENT_DELETE = "storageClient";
const deletesUnchecked = (name: string): boolean =>
  UNCHECKED_STORAGE_DELETIONS.has(name) || name === STORAGE_CLIENT_DELETE;
const UNCHECKED_STORAGE_EXCEPTIONS = new Map([
  ["lib/s3.ts", "Defines the raw transport primitives."],
  [
    "lib/files/delete-organization-file.ts",
    "The checked owner: it deletes only what the hold rule let go in the same transaction.",
  ],
  [
    "lib/uploads/staged-object-deletion.ts",
    "Deletes the staged copy of a finalized upload; a hold keeps the published document, which holds the same bytes.",
  ],
  [
    "lib/email/inbound/ses.ts",
    "Deletes a consumed inbound envelope from the mail bucket; the matter's copy has its own key.",
  ],
  [
    "lib/health/readiness.ts",
    "Deletes only the dedicated RAW_SOURCE_READINESS_KEY health probe object.",
  ],
  [
    "lib/legal-search/corpus-address-holds.ts",
    "Deletes public legal-corpus packs, which belong to no tenant matter.",
  ],
  [
    "lib/legal-search/raw-source-storage.ts",
    "Deletes public legal-corpus raw sources, which belong to no tenant matter.",
  ],
  [
    "lib/legal-search/cz-isir-attachment-raw-sweep.ts",
    "Deletes raw attachments of public proceedings, which belong to no tenant matter.",
  ],
  [
    "handlers/case-law/ingestion/cz-isir-proceeding-removal.ts",
    "Deletes raw sources of public proceedings, which belong to no tenant matter.",
  ],
]);
/**
 * An unchecked delete a module above exports for one caller. The exception
 * covers that call only, no other unchecked delete of the caller.
 */
const UNCHECKED_STORAGE_CALLERS = new Map([
  [
    "deletePublishedUploadCopy",
    {
      path: "handlers/uploads/update.ts",
      reason:
        "Finalize deletes the staged copy once the document that holds the same bytes is published.",
    },
  ],
]);
const uncheckedExceptionCovers = (path: string, name: string): boolean => {
  const caller = UNCHECKED_STORAGE_CALLERS.get(name);
  return caller === undefined
    ? UNCHECKED_STORAGE_EXCEPTIONS.has(path) && deletesUnchecked(name)
    : caller.path === path;
};
const HOLD_CHECKS = new Set(["heldContactIds", "requireNoHold"]);
/**
 * Checks a domain module makes for its own deletes: each takes the fence,
 * reads the `...Held` rule after it, and says what the delete must keep.
 * Each takes the chat's row with the fence.
 */
const DOMAIN_HOLD_CHECKS = new Map([
  ["chatRewriteKeepingOnTx", "/chat/thread-shares/rewrites"],
]);
/** The calls that take the fence without checking a target, or stop unless the
 *  caller has it. */
const HOLD_FENCES = new Set([
  "lockAccountHoldFences",
  "lockLegalHoldOrganization",
  "lockOrganizationForWholeOrganizationWork",
  "requireLegalHoldFence",
  "shareDepartingOrganizationFence",
  "shareLegalHoldFences",
]);
/**
 * The calls that hold a chat's row for the rest of the transaction, or stop
 * unless the caller does. What a chat drew on is written under its row, so a
 * deletion of the chat, or of what belongs to it, holds the row before it
 * reads the hold: the check then covers all the chat ever held.
 */
const CHAT_ROW_LOCKS = new Set([
  "lockChatThreadForHistoryRewrite",
  "lockChatThreadForTurnOnTx",
  "lockChatThreadWithLegalHoldFence",
  "lockChatThreadsBeforeMatterOnTx",
  "lockChatThreadsNoWaitOnTx",
  "lockIdleChatThreadsOnTx",
  "requireChatThreadRow",
]);
/** The deletes of what is a chat's that need no row, by module and function. */
const CHAT_ROW_EXCEPTIONS = new Map([
  [
    "lib/db/chat-queue-gate.ts#takeQueuedChatMessageOnTx",
    "Its one caller holds the chat's row and stores the message in the chat.",
  ],
  [
    "lib/member-assignment-offboarding.ts#clearMemberConnectorAuthorization",
    "Deletes only the outbound actions that never left, which no hold retains, whatever their chat drew on.",
  ],
  [
    "lib/organization-storage-teardown.ts#completeOrganizationDeletion",
    "Any active hold of the organization refuses its deletion, whatever a chat in it drew on.",
  ],
  [
    "lib/review-organization/reset-scope.ts#sweepReviewOrganization",
    "Any active hold of the organization refuses its reset, whatever a chat in it drew on.",
  ],
  [
    "scripts/seed-dev.ts#seed",
    "Development fixture replacement operates only on disposable seeded data.",
  ],
]);
// Each entry names the concrete ownership boundary that permits this module's
// deletions. The reverse census removes exceptions when their call sites vanish.
const EXCEPTIONS = new Map([
  [
    "lib/db/chat-queue-gate.ts",
    "takeQueuedChatMessageOnTx moves a message into the chat: its one caller stores it in the same transaction. endQueuedMessagesOnTx moves what a hold retains to the kept messages in the statement that deletes it.",
  ],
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
    "The guarded organization-file deletion owner itself; its other entry points call the checked one.",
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
    "lib/account-export/queue.ts",
    "Deletes generated account-export archives, not the retained matter sources from which they were generated.",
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
    "handlers/entities/unsaved-copies/keep.ts",
    "Failed copy storage delegates to deleteOrganizationFileWithSignal after the object writer releases its intent.",
  ],
  [
    "lib/entities/unsaved-document-copies.ts",
    "Both callers of endUnsavedCopy lock the organization's hold fence and requireNoHold on the document in that transaction before ending the exact copy.",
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
    "Edit object cleanup delegates to the guarded organization-file deletion owner.",
  ],
  [
    "lib/entity-versions/edit-draft-files.ts",
    "Replaced, finished and unrecorded draft files delegate to the guarded organization-file deletion owner; a held one stays with its removal owed.",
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
    "lib/uploads/staged-object-deletion.ts",
    "Staged object cleanup (comparisons, uploads and files to read contacts from) delegates to the guarded organization-file deletion owner.",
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
    "Unpublished report cleanup delegates to the guarded organization-file deletion owner, which knows an export as a copy no hold keeps.",
  ],
]);

// A computed table can be any table, the derived records included, so a
// module's exception above never covers one; each is named here.
const COMPUTED_TABLE_EXCEPTIONS = new Map([
  [
    "handlers/case-law/ingestion/background-replay-store.ts",
    "Compacts the daily charges of public case-law replays, which belong to no tenant matter.",
  ],
  [
    "db/document-derivative-run-ownership-repair.ts",
    "Removes review and translation runs whose document is already gone, from the two tables its constraint list names.",
  ],
  [
    "lib/member-assignment-offboarding.ts",
    "Removes a former member's own chat settings, shares and read markers, from the six tables its loop names.",
  ],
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
    "The account deletion takes every fence of the member's organizations in lockAccountHoldFences before its first step.",
  ],
  [
    "lib/auth-artifacts.ts",
    "The member removal shares its organization's fence before its first delete; the account deletion takes every fence in lockAccountHoldFences.",
  ],
  [
    "lib/member-assignment-offboarding.ts",
    "The member removal shares its organization's fence before its first delete.",
  ],
  [
    "lib/workspaces/legal-holds/matter-derived-records.ts",
    "Builds the statements only; the matter teardown and the deletion finish run them after lockLegalHoldOrganization.",
  ],
]);

/**
 * The module's one function its hold-governed deletes run through, which
 * checks what the caller fenced. A delete there outside it is uncovered.
 */
const DELETE_OWNERS = new Map([
  ["lib/account-deletion-steps.ts", "holdGovernedRows"],
]);

type Deletion = {
  location: string;
  /** The top-level function or constant the delete is in. */
  within: string | undefined;
  /** A delete of what is a chat's, whose row no call holds before the hold is read. */
  unheldChat: boolean;
  /** The calls the delete is, or is chained into, an argument of. */
  passedTo: string[];
  guarded: boolean;
  /** Whether it excludes held rows, but no fence precedes it here. */
  unfenced: boolean;
  /** Whether a module's exception may cover the deletion. */
  exemptible: boolean;
};

type DeletionCensus = { deletions: Deletion[] };

const censusSource = (
  source: string,
  fileName = "census.ts",
): DeletionCensus => {
  const { program, locate } = parseSource(fileName, source);
  const parents = parentMap(program);
  const imports = new Map<string, string>();
  const ownerChecks = new Set<string>();
  const fenceCalls = new Set<string>();
  const chatRowCalls = new Set<string>();
  /** Each imported hold predicate, by its local name. */
  const heldPredicates = new Map<string, string>();
  for (const statement of topLevelImports(program)) {
    for (const { local, imported } of namedImports(statement)) {
      imports.set(local, imported);
      const domainModule = DOMAIN_HOLD_CHECKS.get(imported);
      if (
        domainModule !== undefined &&
        statement.source.value.endsWith(domainModule)
      ) {
        ownerChecks.add(local);
        chatRowCalls.add(local);
      }
      if (
        CHAT_ROW_LOCKS.has(imported) &&
        /\/(?:db\/aggregate-lock|legal-holds\/holds)$/u.test(
          statement.source.value,
        )
      ) {
        chatRowCalls.add(local);
      }
      if (!statement.source.value.includes("/legal-holds/")) {
        continue;
      }
      if (HOLD_CHECKS.has(imported)) {
        ownerChecks.add(local);
      }
      if (HOLD_FENCES.has(imported)) {
        fenceCalls.add(local);
      }
      heldPredicates.set(local, imported);
    }
  }
  /**
   * The table a local name is a `const` alias of. A name the module also
   * binds in another way is no alias: the census cannot tell them apart.
   */
  const aliases = new Map<string, string | undefined>();
  walk(program, (node) => {
    if (
      node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression"
    ) {
      for (const parameter of node.params) {
        if (parameter.type === "Identifier") {
          aliases.set(parameter.name, undefined);
        }
      }
    }
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier") {
      return;
    }
    const { name } = node.id;
    const table =
      node.init?.type === "Identifier"
        ? (imports.get(node.init.name) ?? node.init.name)
        : undefined;
    aliases.set(
      name,
      table !== undefined &&
        TABLES.has(table) &&
        (!aliases.has(name) || aliases.get(name) === table)
        ? table
        : undefined,
    );
  });
  /** The names that hold the storage client: `const s3 = getS3()`. */
  const storageClients = new Set<string>();
  walk(program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init?.type === "CallExpression" &&
      node.init.callee.type === "Identifier" &&
      (imports.get(node.init.callee.name) ?? node.init.callee.name) === "getS3"
    ) {
      storageClients.add(node.id.name);
    }
  });
  const canonicalName = (expression: Node): string | undefined => {
    const node =
      expression.type === "ChainExpression"
        ? expression.expression
        : expression;
    if (node.type === "Identifier") {
      return aliases.get(node.name) ?? imports.get(node.name) ?? node.name;
    }
    if (node.type === "MemberExpression" && !node.computed) {
      return node.property.type === "PrivateIdentifier"
        ? `#${node.property.name}`
        : node.property.name;
    }
    return undefined;
  };
  /** Where each transaction first checks a hold. */
  const checkedFrom = new Map<Node, number>();
  /** Every place each transaction checks a hold. */
  const checks = new Map<Node, number[]>();
  /** Where each transaction first holds a chat's row. */
  const chatRowsFrom = new Map<Node, number>();
  /** Where each transaction first takes a hold fence. */
  const fencedFrom = new Map<Node, number>();
  /** Whether `node` is the `try` of `Result.tryPromise`, which runs in place. */
  const runsInPlace = (node: Node): boolean => {
    const property = parents.get(node);
    const options = property && parents.get(property);
    const call = options && parents.get(options);
    return (
      property?.type === "Property" &&
      canonicalName(property.key) === "try" &&
      call?.type === "CallExpression" &&
      canonicalName(call.callee) === "tryPromise"
    );
  };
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
      if (!isFunctionLike(current) || runsInPlace(current)) {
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
  const startsFrom = (first: Map<Node, number>, node: Node): void => {
    const owner = transactionOwner(node);
    first.set(owner, Math.min(node.start, first.get(owner) ?? node.start));
  };
  const follows = (first: Map<Node, number>, node: Node): boolean =>
    (first.get(transactionOwner(node)) ?? node.start) < node.start;
  walk(program, (node) => {
    if (node.type !== "CallExpression" || node.callee.type !== "Identifier") {
      return;
    }
    if (ownerChecks.has(node.callee.name)) {
      startsFrom(checkedFrom, node);
      const owner = transactionOwner(node);
      checks.set(owner, [...(checks.get(owner) ?? []), node.start]);
    }
    if (chatRowCalls.has(node.callee.name)) {
      startsFrom(chatRowsFrom, node);
    }
    if (fenceCalls.has(node.callee.name)) {
      startsFrom(fencedFrom, node);
    }
  });
  /** Whether `predicate` says a hold retains the deleted `table`'s row. */
  const saysHeld = (predicate: Node | undefined, table: Node): boolean => {
    if (predicate?.type === "Identifier") {
      const held = HELD_PREDICATE_TABLES.get(
        heldPredicates.get(predicate.name) ?? "",
      );
      return held !== undefined && held === canonicalName(table);
    }
    // `${kind.table}` is deleted under the rule of that same `kind`.
    return (
      predicate?.type === "CallExpression" &&
      predicate.callee.type === "Identifier" &&
      heldPredicates.get(predicate.callee.name) === HELD_PREDICATE_OF_RECORD &&
      table.type === "MemberExpression" &&
      canonicalName(table) === "table" &&
      table.object.type === "Identifier" &&
      predicate.arguments[0]?.type === "Identifier" &&
      predicate.arguments[0].name === table.object.name
    );
  };
  /** The conditions that all have to be true for `condition` to be. */
  const conjuncts = (condition: Node): Node[] =>
    condition.type === "CallExpression" &&
    canonicalName(condition.callee) === "and"
      ? condition.arguments.flatMap(conjuncts)
      : [condition];
  /** Whether the delete's own `.where(...)` is narrowed by `not(...Held)`. */
  const excludesHeldRows = (deletion: Node, table: Node): boolean => {
    const member = parents.get(deletion);
    const where = member && parents.get(member);
    return (
      member?.type === "MemberExpression" &&
      canonicalName(member) === "where" &&
      where?.type === "CallExpression" &&
      where.arguments
        .flatMap(conjuncts)
        .some(
          (condition) =>
            condition.type === "CallExpression" &&
            canonicalName(condition.callee) === "not" &&
            saysHeld(condition.arguments.at(0), table),
        )
    );
  };
  const sqlText = (quasi: TemplateLiteral, index: number): string => {
    const value = quasi.quasis[index]?.value;
    return value?.cooked ?? value?.raw ?? "";
  };
  /** `text` up to the parenthesis that closes the statement it begins in. */
  const ownStatement = (text: string): string => {
    let depth = 0;
    for (const { 0: parenthesis, index } of text.matchAll(/[()]/gu)) {
      depth += parenthesis === "(" ? 1 : -1;
      if (depth < 0) {
        return text.slice(0, index);
      }
    }
    return text;
  };
  /**
   * Whether the raw delete of the table interpolated at `index` is narrowed
   * by `NOT ${...Held}`: a term of a flat `WHERE ... AND ...`. Parentheses
   * around it and an `OR` anywhere in the statement are more than the census
   * reads, so they do not count.
   */
  const statementExcludesHeldRows = (
    quasi: TemplateLiteral,
    index: number,
  ): boolean => {
    const table = quasi.expressions[index];
    const rest = quasi.quasis
      .keys()
      .drop(index + 1)
      .map((part) => sqlText(quasi, part))
      .toArray();
    if (/\bOR\b/iu.test(ownStatement(rest.join("\0")))) {
      return false;
    }
    let before = sqlText(quasi, index + 1);
    for (const [offset, expression] of quasi.expressions
      .slice(index + 1)
      .entries()) {
      if (
        table !== undefined &&
        /^\s*WHERE\s(?:[^()]*\sAND\s+|\s*)NOT\s+$/iu.test(before) &&
        saysHeld(expression, table)
      ) {
        return true;
      }
      before += `\0${sqlText(quasi, index + 2 + offset)}`;
    }
    return false;
  };
  /** Up to the statement: a call in the same expression only. */
  const receivingCalls = (node: Node): string[] => {
    const calls: string[] = [];
    const passed = new Set([node]);
    for (const current of ancestorsOf(node, parents)) {
      if (isFunctionLike(current)) {
        break;
      }
      if (current.type === "CallExpression" && !passed.has(current.callee)) {
        calls.push(canonicalName(current.callee) ?? COMPUTED_TABLE);
      }
      passed.add(current);
    }
    return calls;
  };
  /** Whether the chat's row is held before the last check ahead of `node`. */
  const holdsChatRow = (node: Node): boolean => {
    const owner = transactionOwner(node);
    const lastCheck = checks.get(owner)?.findLast((at) => at < node.start);
    const heldFrom = chatRowsFrom.get(owner);
    // A domain's check takes the row itself, so the two may be one call.
    return heldFrom !== undefined && heldFrom <= (lastCheck ?? node.start);
  };
  const topLevelName = (node: Node): string | undefined => {
    let name: string | undefined;
    for (const current of ancestorsOf(node, parents)) {
      if (
        (current.type === "VariableDeclarator" ||
          current.type === "FunctionDeclaration") &&
        current.id?.type === "Identifier"
      ) {
        name = current.id.name;
      }
    }
    return name;
  };
  const deletions: Deletion[] = [];
  const recordDeletion = ({
    node,
    name,
    excludesHeld = false,
  }: {
    node: Node;
    name: string;
    excludesHeld?: boolean;
  }): void => {
    const checked = follows(checkedFrom, node);
    const fenced = follows(fencedFrom, node);
    deletions.push({
      location: `${locate(node.start).line}:${name}`,
      within: topLevelName(node),
      unheldChat: CHAT_OWNED_TABLES.has(name) && !holdsChatRow(node),
      passedTo: receivingCalls(node),
      guarded: checked || (excludesHeld && fenced),
      unfenced: !checked && excludesHeld && !fenced,
      exemptible: !neverExempt(name) && !deletesUnchecked(name),
    });
  };
  // A raw delete handed on by name (`deleteObject = deleteS3ObjectWithSignal`)
  // runs elsewhere, so its import is what the census records.
  for (const statement of topLevelImports(program)) {
    for (const { imported } of namedImports(statement)) {
      if (UNCHECKED_STORAGE_DELETIONS.has(imported)) {
        recordDeletion({ node: statement, name: imported });
      }
    }
  }
  /** Record a row deletion, unless it names a table no hold concerns. */
  const recordRowDeletion = ({
    table,
    ...deletion
  }: {
    node: Node;
    /** The table's schema name; `undefined` when the census cannot name it. */
    table: string | undefined;
    excludesHeld?: boolean;
  }): void => {
    if (table === undefined || !TABLES.has(table)) {
      recordDeletion({ ...deletion, name: COMPUTED_TABLE });
    } else if (PROTECTED_TABLES.has(table)) {
      recordDeletion({ ...deletion, name: table });
    }
  };
  /** Whether a one-argument `.delete(...)` is a statement's. */
  const deletesRows = (call: CallExpression, table: Node): boolean => {
    const parent = parents.get(call);
    return (
      call.arguments.length === 1 &&
      (TABLES.has(canonicalName(table) ?? "") ||
        (parent?.type === "MemberExpression" &&
          ["returning", "where"].includes(canonicalName(parent) ?? "")) ||
        (call.callee.type === "MemberExpression" &&
          DATABASE_HANDLE.test(canonicalName(call.callee.object) ?? "")))
    );
  };
  const recordRawDeletions = ({
    node,
    text,
    interpolated,
  }: {
    node: Node;
    text: string;
    /** The index of the expression after `text`, in its template. */
    interpolated?: { quasi: TemplateLiteral; index: number };
  }): void => {
    for (const match of text.matchAll(RAW_DELETE)) {
      const { plain, qualified, quoted } = match.groups ?? {};
      const sqlName = quoted ?? plain?.toLowerCase();
      const table = interpolated?.quasi.expressions[interpolated.index];
      if (sqlName !== undefined) {
        recordRowDeletion({
          node,
          table: qualified ? undefined : TABLE_BY_SQL_NAME.get(sqlName),
        });
      } else if (
        interpolated !== undefined &&
        table !== undefined &&
        match.index + match[0].length === text.length
      ) {
        recordRowDeletion({
          node,
          table: canonicalName(table),
          excludesHeld: statementExcludesHeldRows(
            interpolated.quasi,
            interpolated.index,
          ),
        });
      } else {
        recordRowDeletion({ node, table: undefined });
      }
    }
  };
  walk(program, (node) => {
    if (node.type === "CallExpression") {
      const { callee } = node;
      const name = canonicalName(callee);
      const argument = node.arguments.at(0);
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
        ((callee.object.type === "CallExpression" &&
          canonicalName(callee.object.callee) === "getS3") ||
          (callee.object.type === "Identifier" &&
            storageClients.has(callee.object.name)));
      if (storageDeletion || sdkDeletion || bunStorageDeletion) {
        recordDeletion({
          node,
          name:
            sdkDeletion || bunStorageDeletion ? STORAGE_CLIENT_DELETE : name,
        });
      } else if (
        name === "delete" &&
        argument !== undefined &&
        deletesRows(node, argument)
      ) {
        recordRowDeletion({
          node,
          table: canonicalName(argument),
          excludesHeld: excludesHeldRows(node, argument),
        });
      }
    }
    if (node.type === "TemplateLiteral") {
      for (const index of node.quasis.keys()) {
        recordRawDeletions({
          node,
          text: sqlText(node, index),
          interpolated: { quasi: node, index },
        });
      }
    }
    if (node.type === "Literal" && typeof node.value === "string") {
      recordRawDeletions({ node, text: node.value });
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

/** The name in a deletion's `line:name` location. */
const nameAt = (location: string): string =>
  location.slice(location.indexOf(":") + 1);

const uncoveredDeletions = (
  path: string,
  { deletions }: DeletionCensus,
): string[] => {
  const excepted = EXCEPTIONS.has(path);
  const computedExcepted = COMPUTED_TABLE_EXCEPTIONS.has(path);
  const callerFenced = CALLER_FENCED.has(path);
  const owner = DELETE_OWNERS.get(path);
  return deletions
    .filter(
      ({ exemptible, guarded, location, passedTo, unfenced }) =>
        (owner !== undefined && unfenced && !passedTo.includes(owner)) ||
        (!guarded &&
          !(callerFenced && unfenced) &&
          !(excepted && exemptible) &&
          !uncheckedExceptionCovers(path, nameAt(location)) &&
          !(computedExcepted && location.endsWith(`:${COMPUTED_TABLE}`))),
    )
    .map(({ location }) => `${path}:${location}`);
};
const uncoveredModule = (path: string, source: string): string[] =>
  uncoveredDeletions(path, censusSource(source, path));

/**
 * The deletes of chats, and of what belongs to one, where nothing holds the
 * chat's row before the hold is read. One that runs through its module's owner is held there (`holdGovernedRows`).
 */
const unheldChatDeletions = (path: string, { deletions }: DeletionCensus) =>
  deletions
    .filter(
      ({ passedTo, unheldChat }) =>
        unheldChat && !passedTo.includes(DELETE_OWNERS.get(path) ?? ""),
    )
    .map(({ location, within }) => ({
      location: `${path}:${location}`,
      owner: `${path}#${within ?? "module"}`,
    }));
const unheldChatDeletes = (path: string, source: string) =>
  unheldChatDeletions(path, censusSource(source, path));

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

  test.each([
    'import { deleteS3ObjectWithSignal } from "@/api/lib/s3"; await deleteS3ObjectWithSignal(key, signal);',
    'import { deleteS3ObjectWithSignal as erase } from "@/api/lib/s3"; const run = ({ remove = erase }) => remove(key);',
    "await getS3().delete(key);",
    "const s3 = getS3(); await s3.delete(key);",
    "await client.send(new DeleteObjectCommand({ Bucket, Key }));",
  ])(
    "no module exception covers a storage delete that asks no hold: %s",
    (statement) => {
      const path = "handlers/uploads/update.ts";
      const excepted = "lib/files/utils.ts";
      expect(EXCEPTIONS.has(excepted)).toBe(true);
      expect(uncoveredModule(path, statement).length).toBeGreaterThan(0);
      expect(uncoveredModule(excepted, statement).length).toBeGreaterThan(0);
      expect(
        uncoveredModule("lib/uploads/staged-object-deletion.ts", statement),
      ).toEqual([]);
    },
  );

  test("only its one caller may delete the staged copy of a published upload", () => {
    const source =
      'import { deletePublishedUploadCopy } from "@/api/lib/uploads/staged-object-deletion"; await deletePublishedUploadCopy(key);';
    expect(uncoveredModule("handlers/uploads/update.ts", source)).toEqual([]);
    for (const path of [
      "handlers/uploads/delete.ts",
      "lib/files/utils.ts",
      "lib/uploads/staged-object-deletion.ts",
    ]) {
      expect(uncoveredModule(path, source).length, path).toBeGreaterThan(0);
    }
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

  test("a chat rewrite's own check covers its delete, only from its module", () => {
    const source = (module: string) => `
      import { chatRewriteKeepingOnTx } from "${module}";
      await safeDb(async (tx) => {
        const keeping = await chatRewriteKeepingOnTx({ tx, threadId });
        await store({ remove: async () => { await tx.delete(chatMessages); } });
      });
    `;
    const path = "handlers/fixture/rewrite.ts";
    expect(
      uncoveredModule(
        path,
        source("@/api/handlers/chat/thread-shares/rewrites"),
      ),
    ).toEqual([]);
    expect(uncoveredModule(path, source("@/api/lib/unrelated"))).toHaveLength(
      1,
    );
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

  test("a hold check counts from where it runs", () => {
    const check = "await requireNoHold({ tx, organizationId, target });";
    const remove = "await tx.delete(contacts).where(byId);";
    const inTransaction = (body: string) => `
      import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
      await safeDb(async (tx) => { ${body} });
    `;
    const path = "handlers/fixture/delete.ts";
    expect(uncoveredModule(path, inTransaction(`${check} ${remove}`))).toEqual(
      [],
    );
    expect(uncoveredModule(path, inTransaction(`${remove} ${check}`))).toEqual([
      `${path}:3:contacts`,
    ]);
  });

  test.each([
    "tx.delete(target)",
    "tx.delete(targets[0]).where(byId)",
    "tx.delete(pickTable(kind)).where(byId)",
    "store.delete(target).where(byId)",
    "scopedDb.delete(target)",
    "const target = entities; { const target = other; } tx.delete(target)",
    "const target = entities; run((target) => tx.delete(target))",
    `tx.execute(sql\`DELETE FROM \${sql.identifier(name)}\`)`,
    `tx.execute(sql\`DELETE FROM ONLY \${target}\`)`,
    "tx.execute(sql`DELETE FROM archive.entities`)",
    "tx.execute(sql`DELETE FROM unlisted_records`)",
    `tx.execute(sql.raw(\`DELETE FROM \${name}\`))`,
    `client.query(\`DELETE FROM public."\${name}"\`)`,
  ])(
    "a row deletion the census cannot name needs an entry: %s",
    (statement) => {
      expect(uncoveredModule("lib/workflow-queue.ts", statement)).toEqual([
        "lib/workflow-queue.ts:1:computedTable",
      ]);
    },
  );

  test.each([
    ["const target = entities; tx.delete(target)", "entities"],
    ["tx.delete(schema.entities)", "entities"],
    ["tx.delete(chatMessages).where(byId)", "chatMessages"],
    ["tx.delete(fileChatThreads).where(byId)", "fileChatThreads"],
    ["tx.execute(sql`DELETE FROM ONLY chat_messages`)", "chatMessages"],
    ["tx.execute(sql`DELETE FROM ONLY public.entities`)", "entities"],
    ['tx.execute(sql`delete from "public"."entities" e`)', "entities"],
    ['client.query("DELETE FROM entities")', "entities"],
  ])("%s deletes protected rows", (statement, table) => {
    expect(uncoveredModule("handlers/fixture/delete.ts", statement)).toEqual([
      `handlers/fixture/delete.ts:1:${table}`,
    ]);
  });

  test.each([
    "pending.delete(key)",
    "this.claims.delete(id)",
    "app.delete('/contacts/:id', handler)",
    "tx.delete(schedulerJobRuns).where(byId)",
    "tx.execute(sql`DELETE FROM scheduler_job_runs`)",
  ])("%s deletes nothing a hold retains", (statement) => {
    expect(censusSource(statement).deletions).toEqual([]);
  });

  test("the census covers every table the hold rules read", () => {
    expect([...PROTECTED_TABLES]).toEqual(
      expect.arrayContaining([
        "chatMessages",
        "chatThreads",
        "entities",
        "fileChatThreads",
        "workspaceContacts",
        "workspaces",
      ]),
    );
    expect(Object.fromEntries(HELD_PREDICATE_TABLES)).toEqual({
      aiMemoryHeld: "aiMemories",
      chatKeptQueuedMessageHeld: "chatKeptQueuedMessages",
      chatQueuedMessageHeld: "chatQueuedMessages",
      chatSubagentRunHeld: "chatSubagentRuns",
      chatThreadHeld: "chatThreads",
      desktopEditHandoffHeld: "desktopEditHandoffs",
      desktopEditSessionHeld: "desktopEditSessions",
      fileChatThreadHeld: "fileChatThreads",
      folioCollabRoomHeld: "folioCollabRooms",
      matterHeld: "workspaces",
      outboundActionHeld: "outboundActions",
      pdfSigningSessionHeld: "pdfSigningSessions",
      pendingUploadHeld: "pendingUploads",
      skillBlindTestHeld: "skillBlindTests",
      unsavedCopyHeld: "unsavedDocumentCopies",
      userFileHeld: "userFiles",
    });
  });

  test("raw DELETE FROM calls require a hold check", () => {
    const source =
      "await tx.execute(sql`DELETE FROM workspace_contacts WHERE id = " +
      "$" +
      "{id}`);";
    expect(censusSource(source).deletions).toMatchObject([
      {
        location: "1:workspaceContacts",
        passedTo: ["execute"],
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
      'import { aiMemoryHeld as held, chatThreadHeld, matterDerivedRecordHeld as recordHeld, shareLegalHoldFences as fence } from "@/api/lib/workspaces/legal-holds/holds"; await fence({ tx, organizationIds });';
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
      // The predicate has to be a condition of its own, on the deleted table.
      ["tx.delete(aiMemories).where(and(drawsOn, and(recent, not(held))))", []],
      [
        "tx.delete(aiMemories).where(or(drawsOn, not(held)))",
        [`${teardown}:2:aiMemories`],
      ],
      [
        "tx.delete(aiMemories).where(and(drawsOn, or(recent, not(held))))",
        [`${teardown}:2:aiMemories`],
      ],
      [
        "tx.delete(aiMemories).where(and(drawsOn, not(chatThreadHeld)))",
        [`${teardown}:2:aiMemories`],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${aiMemories} WHERE \${drawsOn} OR NOT \${held}\`)`,
        [`${teardown}:2:aiMemories`],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${aiMemories} WHERE NOT \${held} OR \${drawsOn}\`)`,
        [`${teardown}:2:aiMemories`],
      ],
      // Every later part of the statement counts, not only the next one.
      [
        `tx.execute(sql\`DELETE FROM \${aiMemories} WHERE NOT \${held} AND \${drawsOn} OR \${recent}\`)`,
        [`${teardown}:2:aiMemories`],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${aiMemories} WHERE NOT \${held} AND \${drawsOn} AND lower(\${kind}) = 'note' OR \${recent}\`)`,
        [`${teardown}:2:aiMemories`],
      ],
      // What encloses the statement is not part of it.
      [
        `tx.execute(sql\`WITH gone AS (DELETE FROM \${aiMemories} WHERE NOT \${held} AND \${drawsOn}) SELECT \${recent} OR \${other}\`)`,
        [],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${aiMemories} WHERE (\${drawsOn} AND NOT \${held})\`)`,
        [`${teardown}:2:aiMemories`],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${aiMemories} WHERE \${drawsOn} AND NOT \${chatThreadHeld}\`)`,
        [`${teardown}:2:aiMemories`],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${record.table} WHERE NOT \${recordHeld(other)}\`)`,
        [`${teardown}:2:computedTable`],
      ],
      // A computed table can be any of them.
      [
        `tx.execute(sql\`DELETE FROM \${record.table} WHERE \${drawsOn}\`)`,
        [`${teardown}:2:computedTable`],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${record.table} WHERE \${recordHeld(record)}\`)`,
        [`${teardown}:2:computedTable`],
      ],
      [
        `tx.execute(sql\`DELETE FROM \${record.table} WHERE NOT \${recordHeld(record)}\`)`,
        [],
      ],
    ] as const) {
      expect(
        uncoveredModule(teardown, `${imports}\nawait ${statement};`),
      ).toEqual([...uncovered]);
    }
  });

  test("an account deletion step's delete goes through the module's one owner", () => {
    const path = "lib/account-deletion-steps.ts";
    const remove =
      "tx.delete(aiMemories).where(not(aiMemoryHeld)).returning(columns)";
    for (const [statement, uncovered] of [
      [`holdGovernedRows(${remove}, options)`, []],
      [`queueDeletedObjects(holdGovernedRows(${remove}, options), keys)`, []],
      [remove, [`${path}:2:aiMemories`]],
      [`queueDeletedObjects(${remove}, keys)`, [`${path}:2:aiMemories`]],
    ] as const) {
      expect(
        uncoveredModule(
          path,
          `import { aiMemoryHeld } from "@/api/lib/workspaces/legal-holds/holds";\nawait ${statement};`,
        ),
        statement,
      ).toEqual([...uncovered]);
    }
  });

  test("a chat's delete holds its row before the hold is read", () => {
    const path = "handlers/chat/fixture.ts";
    const lock = "await lockChatThreadForTurnOnTx({ threadId, tx });";
    const inPlace =
      "await Result.tryPromise({ try: async () => await lockChatThreadsNoWaitOnTx({ threadIds, tx }) });";
    const later = `const lockLater = async () => { ${lock} };`;
    const check = "await requireNoHold({ tx, organizationId, target });";
    const remove = "await tx.delete(chatThreads).where(where);";
    for (const [body, held] of [
      [`${lock} ${check} ${remove}`, true],
      [`${inPlace} ${check} ${remove}`, true],
      [`${check} ${lock} ${check} ${remove}`, true],
      [`${lock} ${remove}`, true],
      [`${check} ${remove}`, false],
      [`${check} ${lock} ${remove}`, false],
      [`${check} ${remove} ${lock}`, false],
      [`${later} ${check} ${remove}`, false],
    ] as const) {
      expect(
        unheldChatDeletes(
          path,
          `import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
           import { lockChatThreadForTurnOnTx, lockChatThreadsNoWaitOnTx } from "@/api/lib/db/aggregate-lock";
           export const remove = async (tx) => { ${body} };`,
        ).map(({ owner }) => owner),
        body,
      ).toEqual(held ? [] : [`${path}#remove`]);
    }
  });

  test("the schema keys and the types name the same tables of a chat", () => {
    expect([...CHAT_OWNED_TABLES].toSorted()).toEqual(
      [
        ...Object.keys(CHAT_OWNED_BY_TYPE),
        ...CHAT_OWNED_BY_KEY_ALONE,
      ].toSorted(),
    );
  });

  test("a delete of what belongs to a chat holds the chat's row too", () => {
    const path = "handlers/chat/fixture.ts";
    const check = "await requireNoHold({ tx, organizationId, target });";
    for (const table of ["userFiles", "chatSubagentRuns", "chatMessages"]) {
      const remove = `await tx.delete(${table}).where(where);`;
      for (const [body, held] of [
        [`requireChatThreadRow(tx, threadId); ${check} ${remove}`, true],
        [`await chatRewriteKeepingOnTx({ tx }); ${remove}`, true],
        [
          `await withSkipLockedBatch({ prepare: async (tx) => { await lockIdleChatThreadsOnTx({ threadIds, tx }); }, run: async (tx) => { ${remove} } });`,
          true,
        ],
        [`${check} ${remove}`, false],
        [`${check} requireChatThreadRow(tx, threadId); ${remove}`, false],
      ] as const) {
        expect(
          unheldChatDeletes(
            path,
            `import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
             import { chatRewriteKeepingOnTx } from "@/api/handlers/chat/thread-shares/rewrites";
             import { lockIdleChatThreadsOnTx, requireChatThreadRow } from "@/api/lib/db/aggregate-lock";
             export const remove = async (tx) => { ${body} };`,
          ).map(({ owner }) => owner),
          `${table}: ${body}`,
        ).toEqual(held ? [] : [`${path}#remove`]);
      }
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

  // timeout: the census parses each API and worker module that may delete, once.
  test("every production deletion module checks holds or names its guarded boundary", async () => {
    const uncovered: string[] = [];
    const exercisedExceptions = new Set<string>();
    const uncheckedStorageModules = new Set<string>();
    const uncheckedStorageCalls = new Set<string>();
    const computedTableModules = new Set<string>();
    const callerFencedModules = new Set<string>();
    const unheldChats = new Set<string>();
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
        const census = censusSource(source, path);
        if (
          census.deletions.some(({ exemptible }) => exemptible) &&
          EXCEPTIONS.has(path)
        ) {
          exercisedExceptions.add(path);
        }
        for (const name of census.deletions.map(({ location }) =>
          nameAt(location),
        )) {
          if (UNCHECKED_STORAGE_CALLERS.has(name)) {
            uncheckedStorageCalls.add(name);
          } else if (deletesUnchecked(name)) {
            uncheckedStorageModules.add(path);
          }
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
        uncovered.push(...uncoveredDeletions(path, census));
        for (const { location, owner } of unheldChatDeletions(path, census)) {
          if (CHAT_ROW_EXCEPTIONS.has(owner)) {
            unheldChats.add(owner);
          } else {
            uncovered.push(location);
          }
        }
      }
    }
    expect(uncovered, uncovered.join("\n")).toEqual([]);
    expect([...EXCEPTIONS.keys()].toSorted()).toEqual(
      [...exercisedExceptions].toSorted(),
    );
    expect([...UNCHECKED_STORAGE_EXCEPTIONS.keys()].toSorted()).toEqual(
      [...uncheckedStorageModules].toSorted(),
    );
    expect([...UNCHECKED_STORAGE_CALLERS.keys()].toSorted()).toEqual(
      [...uncheckedStorageCalls].toSorted(),
    );
    expect([...COMPUTED_TABLE_EXCEPTIONS.keys()].toSorted()).toEqual(
      [...computedTableModules].toSorted(),
    );
    expect([...CALLER_FENCED.keys()].toSorted()).toEqual(
      [...callerFencedModules].toSorted(),
    );
    expect([...CHAT_ROW_EXCEPTIONS.keys()].toSorted()).toEqual(
      [...unheldChats].toSorted(),
    );
    for (const reason of [
      ...EXCEPTIONS.values(),
      ...UNCHECKED_STORAGE_EXCEPTIONS.values(),
      ...[...UNCHECKED_STORAGE_CALLERS.values()].map(({ reason: why }) => why),
      ...COMPUTED_TABLE_EXCEPTIONS.values(),
      ...CALLER_FENCED.values(),
      ...CHAT_ROW_EXCEPTIONS.values(),
    ]) {
      expect(reason.trim().length).toBeGreaterThan(30);
    }
  }, 15_000);
});
