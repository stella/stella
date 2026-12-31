import { and, eq, inArray, isNull, or } from "drizzle-orm";

import { properties } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

/** The columns a run of the playbook takes over: its own, and those whose
 *  playbook was deleted and that carry one of its positions. */
export const columnsOfPlaybook = (
  playbookId: SafeId<"playbookDefinition">,
  sourceIds: readonly string[],
) =>
  or(
    eq(properties.playbookDefinitionId, playbookId),
    and(
      isNull(properties.playbookDefinitionId),
      inArray(properties.playbookSourceId, sourceIds),
    ),
  );
