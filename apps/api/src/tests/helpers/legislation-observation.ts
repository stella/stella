import {
  allocateLegislationObservation,
  processLegislationDocument,
} from "@/api/handlers/legislation/ingestion";

type WriterArgs = Parameters<typeof processLegislationDocument>;

/** Each fixture call represents a distinct single-document page. */
export const processSingleLegislationDocument = async (
  input: WriterArgs[0],
  scopedDb: WriterArgs[1],
  options: Omit<WriterArgs[2], "observation"> = {},
) =>
  await processLegislationDocument(input, scopedDb, {
    ...options,
    observation: await allocateLegislationObservation(input.sourceId, scopedDb),
  });
