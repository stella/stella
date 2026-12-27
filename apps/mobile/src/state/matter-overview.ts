import type { Result } from "better-result";
import type { Temporal } from "temporal-polyfill/full";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import type { ApiError } from "@/state/api-request";
import { listRecentDocuments } from "@/state/matter-entities";
import type { MatterEntity } from "@/state/matter-entities";
import { listTasks } from "@/state/tasks";
import type { TaskSummary } from "@/state/tasks";

/** How many of each the overview names, as the web's does. */
const DOCUMENTS_SHOWN = 3;
const TASKS_SHOWN = 4;

/** Each half answers for itself: one that failed takes nothing from the other. */
export type MatterOverview = {
  /** The documents changed last, latest first. */
  readonly documents: Result<readonly MatterEntity[], ApiError>;
  /** Open tasks, anyone's: overdue first, then by deadline, undated last. */
  readonly tasks: Result<readonly TaskSummary[], ApiError>;
};

/** What a matter opens with: what is due next and what changed last. */
export const readMatterOverview = async ({
  fetch,
  fileField,
  matterId,
  source,
  today,
}: {
  readonly fetch: Fetch;
  /** The matter's documents column, when known: it names files' formats. */
  readonly fileField: Promise<string | null>;
  readonly matterId: string;
  readonly source: AccessTokenSource;
  readonly today: Temporal.PlainDate;
}): Promise<MatterOverview> => {
  const [tasks, documents] = await Promise.all([
    listTasks({
      fetch,
      source,
      today,
      view: { matterId, show: "open", whose: "everyone" },
    }),
    listRecentDocuments({
      fetch,
      fileFieldId: await fileField,
      limit: DOCUMENTS_SHOWN,
      source,
      workspaceId: matterId,
    }),
  ]);
  return {
    documents,
    tasks: tasks.map(({ items }) => items.slice(0, TASKS_SHOWN)),
  };
};
