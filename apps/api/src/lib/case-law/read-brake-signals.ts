import { Result } from "better-result";
import { sql } from "drizzle-orm";

import { withTimeout } from "@stll/concurrency/with-timeout";
import type { HealthConfig, Signal } from "@stll/db-load-gate/health";

import { setSharedStatementTimeout } from "@/api/db/shared-pool-timeouts";
import { envBase } from "@/api/env-base";
import { envDbLoadGate } from "@/api/env-db-load-gate";
import type { CaseLawIngestionHandle } from "@/api/lib/case-law/maintenance-lane";
import {
  createEbsSignalReader,
  type EbsConfiguration,
  resolveEbsConfiguration,
} from "@/api/lib/db/ebs-signal-reader";
import { executedRows } from "@/api/lib/db/executed-rows";
import { logger } from "@/api/lib/observability/logger";
import { getPgErrorCode } from "@/api/lib/pg-error";
import { isLoopbackHostname } from "@/api/lib/secure-service-url";
import { isRecord } from "@/api/lib/type-guards";

/**
 * Where a read session's load signals come from.
 *
 * - `configured`: the deployment's own setting decides, as for every gate.
 * - `unmetered`: a managed database whose metrics this process was not told
 *   to read. The balance reads as unknown, which holds.
 * - `local`: a developer's own database. It has no metrics and no other
 *   traffic, so nothing holds.
 */
export type ReadBrakeSignalSource =
  { type: "configured" } | { type: "unmetered" } | { type: "local" };

type ReadBrakeSignalSourceFacts = {
  configuration: EbsConfiguration["type"];
  hostname: string;
  /** Whether the server itself says it is a managed one. */
  isManaged: boolean;
};

/**
 * The host alone proves nothing: a tunnel gives a remote database a loopback
 * address, and a developer's settings switch the metrics off. So the server
 * says what it is, and only one that is both here and unmanaged is local.
 */
export const readBrakeSignalSourceOf = ({
  configuration,
  hostname,
  isManaged,
}: ReadBrakeSignalSourceFacts): ReadBrakeSignalSource => {
  if (configuration === "enabled") {
    return { type: "configured" };
  }
  if (isManaged) {
    return { type: "unmetered" };
  }
  return isLoopbackHostname(hostname)
    ? { type: "local" }
    : { type: "configured" };
};

/** The administrator role every RDS server has, and no other. */
const MANAGED_SERVER_ROLE = "rdsadmin";

const SERVER_QUESTION_TIMEOUT_MS = 10_000;

/**
 * Whether the server is a managed one. Only its own "no" makes it unmanaged: a
 * question that failed, ran out of time or came back empty proves nothing, and
 * a server nobody could identify is held like production.
 */
export const readIsManaged = async (
  ingestionDb: CaseLawIngestionHandle,
  timeoutMs = SERVER_QUESTION_TIMEOUT_MS,
): Promise<boolean> => {
  const asked = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async () =>
          executedRows(
            await ingestionDb(async (tx) => {
              await setSharedStatementTimeout(tx, timeoutMs);
              return await tx.execute(
                sql`SELECT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = ${MANAGED_SERVER_ROLE}) AS managed`,
              );
            }),
          ).at(0),
        { label: "case-law read brake server question", timeoutMs },
      ),
    catch: (cause) => ({ sqlState: getPgErrorCode(cause) }),
  });
  return asked.match({
    ok: (server) => !isRecord(server) || server["managed"] !== false,
    err: ({ sqlState }) => {
      logger.warn("case_law.read_brake.server_unidentified", { sqlState });
      return true;
    },
  });
};

/** Read what `readBrakeSignalSourceOf` needs from this process and its server. */
export const readBrakeSignalSource = async (
  ingestionDb: CaseLawIngestionHandle,
): Promise<ReadBrakeSignalSource> => {
  const configuration = resolveEbsConfiguration(envDbLoadGate).type;
  return readBrakeSignalSourceOf({
    configuration,
    hostname: new URL(envBase.DATABASE_URL).hostname,
    isManaged:
      configuration === "enabled" || (await readIsManaged(ingestionDb)),
  });
};

/** The balance of a managed database nobody configured: unknown, so it holds. */
export const unmeteredEbsSignalReader = (options: {
  clock: () => number;
  config: HealthConfig;
}): (() => Promise<Signal>) =>
  createEbsSignalReader({ ...options, configuration: { type: "missing" } });
