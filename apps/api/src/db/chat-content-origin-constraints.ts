import { constraintRepairs } from "./constraint-repairs";
import { readConstraintPresence } from "./online-constraint-completion";
import {
  ensureUserReferenceNotValid,
  validateOnlineConstraints,
} from "./online-ddl";
import type {
  OnlineConstraintValidation,
  OnlineUserReference,
} from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20261231233511_chat_content_origin";

const TABLES = ["chat_messages", "user_files"] as const;

const ORIGIN_CHECKS = TABLES.map((tableName) => ({
  tableName,
  constraintName: `${tableName}_origin_check`,
})) satisfies readonly OnlineConstraintValidation[];

const AUTHOR_REFERENCES = TABLES.map((tableName) => ({
  tableName,
  constraintName: `${tableName}_author_user_id_user_id_fk`,
  column: "author_user_id",
})) satisfies readonly OnlineUserReference[];

export const CHAT_CONTENT_ORIGIN_CONSTRAINTS = [
  ...ORIGIN_CHECKS,
  ...AUTHOR_REFERENCES.map(({ tableName, constraintName }) => ({
    tableName,
    constraintName,
  })),
] satisfies readonly OnlineConstraintValidation[];

/**
 * A migration keeps every lock to its end, and a reference to `user` locks
 * that table too. So the references are installed here, one at a time, instead
 * of beside the columns in the migration.
 */
export const CHAT_CONTENT_ORIGIN_REPAIRS = [
  ...constraintRepairs(INTRODUCED_BY, ORIGIN_CHECKS),
  ...AUTHOR_REFERENCES.map(
    (reference) =>
      ({
        name: reference.constraintName,
        introducedBy: INTRODUCED_BY,
        readCompletion: async (connection) => {
          const presence = await readConstraintPresence({
            connection,
            tableName: reference.tableName,
            constraintName: reference.constraintName,
            reader: reference.constraintName,
          });
          return presence === "valid"
            ? { type: "complete" }
            : {
                type: "incomplete",
                reason: `${reference.constraintName} is ${presence === "absent" ? "not installed" : "not validated"}`,
              };
        },
        repair: async (connection, tables) => {
          const installed = await ensureUserReferenceNotValid({
            connection,
            tables,
            reference,
            step: reference.constraintName,
          });
          return installed.type === "deferred"
            ? installed
            : await validateOnlineConstraints({
                connection,
                tables,
                constraints: [reference],
              });
        },
      }) satisfies OnlineRepair,
  ),
];
