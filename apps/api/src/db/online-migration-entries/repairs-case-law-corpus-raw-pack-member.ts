import { readConstraintCompletion } from "../online-constraint-completion";
import { validateOnlineConstraints } from "../online-ddl";
import type { OnlineMigrationEntry } from "../online-migration-entry";
import {
  RAW_PACK_KIND_MIGRATION,
  rawPackKindConstraint,
} from "./constraints-case-law-corpus-raw-pack-member";

export default {
  id: "repairs-case-law-corpus-raw-pack-member",
  introducedBy: RAW_PACK_KIND_MIGRATION,
  lifecycle: "pending",
  type: "repairs",
  values: [
    {
      name: rawPackKindConstraint.constraintName,
      introducedBy: RAW_PACK_KIND_MIGRATION,
      needsIndexes: [],
      readCompletion: async (connection) =>
        await readConstraintCompletion({
          connection,
          ...rawPackKindConstraint,
          repairName: rawPackKindConstraint.constraintName,
        }),
      repair: async (connection, tables) =>
        await validateOnlineConstraints({
          connection,
          tables,
          constraints: [rawPackKindConstraint],
        }),
    },
  ],
} satisfies OnlineMigrationEntry;
