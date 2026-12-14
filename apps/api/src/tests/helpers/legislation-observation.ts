import { sql } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  allocateLegislationObservation,
  processLegislationDocument,
} from "@/api/handlers/legislation/ingestion";

type WriterArgs = Parameters<typeof processLegislationDocument>;

/** The writer runs as the deployment's ingestion role, with its grants only. */
const asIngestionRole =
  (scopedDb: ScopedDb): ScopedDb =>
  async (callback) =>
    await scopedDb(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
      return await callback(tx);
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
