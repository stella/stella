// parser-output-unchanged: the process entry point registers the publisher request gate; parsed output is unchanged.
// parser-output-unchanged: The same NALUS transport now owns status evidence in the shared package.
import "@/api/lib/case-law/ingestion-user-agent";

export {
  createNalusFetch,
  fetchNalus,
  NalusRateLimitedError,
  NALUS_REQUEST_INTERVAL_MS,
  type NalusRequestInit,
} from "@stll/case-law-ingestion-core/publisher-nalus";
