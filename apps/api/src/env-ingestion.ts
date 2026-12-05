// parser-output-unchanged: reads only the ingestion user agent override; parsed records do not depend on it.
import * as v from "valibot";

import { readAdapterActivation } from "@stll/case-law-ingestion-core/adapter-manifest";

import { envBaseServerSchema } from "@/api/env-base-schema";

const ingestionEnvironmentSchema = v.object({
  INGESTION_USER_AGENT: envBaseServerSchema.INGESTION_USER_AGENT,
});

export const readIngestionAdapterActivation = () =>
  readAdapterActivation(Bun.env);

/**
 * Reads the ingestion user-agent override without validating the whole API
 * environment: offline tools import ingestion adapters only to map and hash
 * records. An empty value counts as unset, as it does in `envBase`.
 */
export const readIngestionUserAgentOverride = () =>
  v.parse(ingestionEnvironmentSchema, {
    INGESTION_USER_AGENT: process.env["INGESTION_USER_AGENT"] || undefined,
  }).INGESTION_USER_AGENT;
