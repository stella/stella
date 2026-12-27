import * as p from "drizzle-orm/pg-core";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { unsavedDocumentCopyAuthorPolicies } from "@/api/db/rls";

import {
  ownerPolicy,
  pUuid,
  safeUuid,
  safeWorkspaceId,
  sql,
  timestamptz,
  user,
  wsPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities } from "./entities";

/**
 * What a copy holds: a Word file built anew from the open document, or the
 * document as the editor keeps it, when no file could be built at all.
 */
export const UNSAVED_COPY_FORMATS = ["docx", "editor-state"] as const;

export type UnsavedCopyFormat = (typeof UNSAVED_COPY_FORMATS)[number];

export const UNSAVED_COPY_MIME_TYPES = {
  docx: DOCX_MIME_TYPE,
  "editor-state": "application/json",
} as const satisfies Record<UnsavedCopyFormat, string>;

const UNSAVED_COPY_FORMAT_SQL_VALUES = sql.raw(
  UNSAVED_COPY_FORMATS.map((format) => `'${format}'`).join(", "),
);

/**
 * A person's text that could not be written into their document, kept beside it
 * until they decide. One row per run of an editor: a later state of that run
 * replaces it, and a stored draft of that run that holds it ends it. Nothing
 * another tab, device or person saves does either, and it never expires.
 *
 * Whoever opens the matter may learn that a copy exists. Its text is in file
 * storage and handed to its author only, while they may open the document.
 */
export const unsavedDocumentCopies = p.pgTable(
  "unsaved_document_copies",
  {
    /** The run of the editor that holds the text, named by the browser. */
    id: pUuid<"unsavedDocumentCopy">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    /** Retained after the editing session closes or expires. */
    sessionId: safeUuid<"desktopEditSession">("session_id").notNull(),
    /** Original file column, retained even if the column goes away. */
    propertyId: safeUuid<"property">("property_id").notNull(),
    /**
     * The person who typed the text, and the only one who reads it. Null once
     * their account is gone: like the document, the text stays in the matter.
     */
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    /** The document's file name when the text was kept. */
    fileName: p.varchar("file_name", { length: 256 }).notNull(),
    /** Counts the states of one run; a lower one never replaces a higher. */
    revision: p.integer("revision").notNull(),
    format: p.text("format", { enum: UNSAVED_COPY_FORMATS }).notNull(),
    /** The stored object; every state gets a new one. */
    fileId: safeUuid<"userFile">("file_id").notNull(),
    sizeBytes: p.integer("size_bytes").notNull(),
    sha256Hex: p.varchar("sha256_hex", { length: 64 }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    /** When the kept text was last replaced by a newer state. */
    keptAt: timestamptz("kept_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "unsaved_document_copies_entity_workspace_fk",
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .index("unsaved_document_copies_entity_idx")
      .on(table.workspaceId, table.entityId, table.createdBy),
    p.index("unsaved_document_copies_created_by_idx").on(table.createdBy),
    // Which copy a stored object belongs to.
    p
      .uniqueIndex("unsaved_document_copies_file_uidx")
      .on(table.workspaceId, table.fileId),
    p.check(
      "unsaved_document_copies_format_check",
      sql`${table.format} in (${UNSAVED_COPY_FORMAT_SQL_VALUES})`,
    ),
    p.check(
      "unsaved_document_copies_revision_check",
      sql`${table.revision} > 0`,
    ),
    p.check("unsaved_document_copies_size_check", sql`${table.sizeBytes} > 0`),
    ownerPolicy("unsaved_document_copies"),
    ...unsavedDocumentCopyAuthorPolicies(),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "context" }],
      ]),
    }),
  ],
);
