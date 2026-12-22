import { and, eq } from "drizzle-orm";

import { anyOf } from "@/api/db/predicates";
import { clauseVersions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedClauseId } from "@/api/lib/safe-id-boundaries";
import type { Position } from "@/api/lib/workflow/playbook-positions";
import { isTierStandard } from "@/api/lib/workflow/position-runtime";

// Saving and grading must resolve the same exact clause/version pairs. Separate
// IN lists for the two columns would accept a version of a different clause.
export const playbookClauseRefs = (
  positions: readonly Position[],
  organizationId: SafeId<"organization">,
) => {
  const ids = new Set<SafeId<"clause">>();
  const pins = new Map<
    string,
    { clauseId: SafeId<"clause">; version: number }
  >();
  for (const position of positions) {
    if (!isTierStandard(position)) {
      continue;
    }
    const ideal = position.standard.tiers.acceptable.ideal;
    if (ideal?.source !== "clause") {
      continue;
    }
    const clauseId = brandPersistedClauseId(ideal.clauseId);
    ids.add(clauseId);
    if (ideal.clauseVersion !== undefined) {
      pins.set(`${clauseId}:${String(ideal.clauseVersion)}`, {
        clauseId,
        version: ideal.clauseVersion,
      });
    }
  }
  const pairs = [...pins.values()].map(({ clauseId, version }) =>
    and(
      eq(clauseVersions.clauseId, clauseId),
      eq(clauseVersions.version, version),
    ),
  );
  return {
    clauseIds: [...ids],
    pinnedCount: pins.size,
    versionFilter:
      pairs.length === 0
        ? undefined
        : and(eq(clauseVersions.organizationId, organizationId), anyOf(pairs)),
  };
};
