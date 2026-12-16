import { sql } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  allocateLegislationObservation,
  processLegislationDocument,
} from "@/api/handlers/legislation/ingestion";
import { fenceTransactions } from "@/api/lib/db/fenced-transaction";

type WriterArgs = Parameters<typeof processLegislationDocument>;

/**
 * The writer runs as the deployment's ingestion role, with its grants only. A
 * fence, so that one the caller brings keeps its place in the lock order.
 */
const asIngestionRole = (scopedDb: ScopedDb): ScopedDb =>
  fenceTransactions({
    open: scopedDb,
    enter: async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
    },
  });

/** Each fixture call represents a distinct single-document page. */
export const processSingleLegislationDocument = async (
  input: WriterArgs[0],
  scopedDb: WriterArgs[1],
  options: Omit<WriterArgs[2], "observation"> = {},
) => {
  const ingestionDb = asIngestionRole(scopedDb);
  return await processLegislationDocument(input, ingestionDb, {
    ...options,
    observation: await allocateLegislationObservation(
      input.sourceId,
      ingestionDb,
    ),
  });
};
