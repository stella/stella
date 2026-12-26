import * as p from "drizzle-orm/pg-core";

import {
  ownerPolicy,
  safeUuid,
  safeWorkspaceId,
  timestamptz,
  wsPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities } from "./entities";
import { userFiles } from "./files-views";

/**
 * Where a chat's file was saved: at most one document per file and matter, so
 * a repeated save finds the first one. The document holds its own copy of the
 * bytes. Deleting either side deletes only this link, never the other side,
 * and the link is no reason to keep a chat file nothing else names.
 */
export const chatFileDocuments = p.pgTable(
  "chat_file_documents",
  {
    /** The chat's file, as the chat delivered or received it. */
    userFileId: safeUuid<"userFile">("user_file_id")
      .notNull()
      .references(() => userFiles.id, { onDelete: "cascade" }),
    /** The matter it was saved to. */
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The document that holds it there. */
    entityId: safeUuid<"entity">("entity_id").notNull(),
    /** The last time someone saved the file there, also when it already was. */
    savedAt: timestamptz("saved_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      name: "chat_file_documents_pk",
      columns: [table.userFileId, table.workspaceId],
    }),
    p
      .foreignKey({
        name: "chat_file_documents_entity_workspace_fk",
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .index("chat_file_documents_entity_idx")
      .on(table.entityId, table.workspaceId),
    p.index("chat_file_documents_workspace_idx").on(table.workspaceId),
    ownerPolicy("chat_file_documents"),
    // Reads join `entities`, whose own policies decide whether the document
    // is shown.
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "context" }],
      ]),
    }),
  ],
);
