import * as schema from "@/api/db/schema";
import { folioCollabRooms, workspaces as matters } from "@/api/db/schema";

declare const tx: {
  update: (table: unknown) => { set: (values: object) => unknown };
};
declare const at: Date;

// oxlint-disable-next-line no-direct-matter-activity-write/no-direct-matter-activity-write -- fixture: a renamed table import must use the activity owner
const _named = tx.update(matters).set({ lastActivityAt: at });
// oxlint-disable-next-line no-direct-matter-activity-write/no-direct-matter-activity-write -- fixture: a namespace import must use the activity owner
const _namespace = tx.update(schema.workspaces).set({ lastActivityAt: at });
// expect-clean: no-direct-matter-activity-write/no-direct-matter-activity-write
const _otherColumn = tx.update(matters).set({ name: "Renamed" });
// expect-clean: no-direct-matter-activity-write/no-direct-matter-activity-write
const _otherTable = tx.update(folioCollabRooms).set({ lastActivityAt: at });

export const __matterActivityWriteFixture = {
  _named,
  _namespace,
  _otherColumn,
  _otherTable,
};
