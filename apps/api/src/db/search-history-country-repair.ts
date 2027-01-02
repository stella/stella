import { panic, Result } from "better-result";
import * as v from "valibot";

import { searchHistoryPathCountry } from "@stll/api-contract/search-history-identity";
import { runBackfillPass } from "@stll/db-load-gate/backfill-pass";
import type { Verdict } from "@stll/db-load-gate/health";

import { getContentEncryptionMasterKey } from "@/api/env-content-encryption";
import { createSafeId } from "@/api/lib/branded-types";
import { decryptContent } from "@/api/lib/content-encryption";
import {
  querySearchHistoryCountryRepairBatch,
  SEARCH_HISTORY_LEGACY_DOCUMENT_SQL,
  SEARCH_HISTORY_PENDING_DOCUMENT_SQL,
} from "@/api/lib/db/aggregate-lock";
import { ConfigurationError } from "@/api/lib/errors/tagged-errors";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { systemAuditRow } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

import { loadGateHealthConfig } from "../env-online-index";
import { createBackfillRuntime } from "./backfill-runtime";
import type {
  OnlineMigrationConnection,
  OnlineMigrationParam,
  OnlineRepair,
  OnlineRepairCompletion,
} from "./online-migration-connection";

const REPAIR_NAME = "search-history-country";
const INTRODUCED_BY = "20261111230200_search_history_country_expand";
const AUDIT_ACTOR = "system:search-history-country-repair";
const BATCH = 50;
// The kind CHECK leaves decision and statute as the only non-search rows.
const openedPath = v.object({ path: v.string() });

type LegacyRow = {
  id: string;
  organizationId: string;
  ciphertext: Buffer;
  iv: Buffer;
};

const decodeLegacyRow = (value: unknown): LegacyRow => {
  if (
    !isRecord(value) ||
    typeof value["id"] !== "string" ||
    typeof value["organization_id"] !== "string" ||
    !(value["ciphertext"] instanceof Uint8Array) ||
    !(value["iv"] instanceof Uint8Array)
  ) {
    return panic("Invalid legacy search history document row");
  }
  return {
    id: value["id"],
    organizationId: value["organization_id"],
    ciphertext: Buffer.from(value["ciphertext"]),
    iv: Buffer.from(value["iv"]),
  };
};

const countryOfLegacyDocument = (plaintext: string): string | null => {
  const json = Result.try((): unknown => JSON.parse(plaintext));
  if (Result.isError(json)) {
    return null;
  }
  const parsed = v.safeParse(openedPath, json.value);
  return parsed.success ? searchHistoryPathCountry(parsed.output.path) : null;
};

const hasRows = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  predicate: string,
) =>
  (
    await connection.query(
      `SELECT 1 FROM public.search_history_entries WHERE ${predicate} LIMIT 1`,
    )
  ).length > 0;

const readCompletion = async (
  connection: OnlineMigrationConnection,
): Promise<OnlineRepairCompletion> => {
  const pending = await hasRows(
    connection,
    SEARCH_HISTORY_PENDING_DOCUMENT_SQL,
  );
  const failed = pending
    ? false
    : await hasRows(
        connection,
        `${SEARCH_HISTORY_LEGACY_DOCUMENT_SQL} AND country_repair_failed_at IS NOT NULL`,
      );
  if (!pending && !failed) {
    return { type: "complete" };
  }
  const reason = failed
    ? "legacy search history documents need classification review"
    : "legacy search history documents await country classification";
  const checkpoint = await connection.query(
    "SELECT 1 FROM public.database_backfill_states WHERE name = $1",
    [REPAIR_NAME],
  );
  return checkpoint.length === 0
    ? { type: "incomplete", reason }
    : {
        type: "pending",
        reason,
        cursor: null,
        holdUntil: null,
        heldSince: null,
      };
};

const CONTENT_KEY = {
  available: "available",
  unavailable: "unavailable",
} as const;
type ContentKeyState = (typeof CONTENT_KEY)[keyof typeof CONTENT_KEY];

/**
 * The migrate task carries only the database credential, so it cannot read
 * the content key; any other key failure still stops the repair.
 */
const readContentKeyState = (): ContentKeyState => {
  const key = Result.try({
    try: () => getContentEncryptionMasterKey(),
    catch: (cause: unknown) => cause,
  });
  if (key.isOk()) {
    return key.value === null ? CONTENT_KEY.unavailable : CONTENT_KEY.available;
  }
  if (key.error instanceof ConfigurationError) {
    return CONTENT_KEY.unavailable;
  }
  throw key.error;
};

type RepairRuntimeOptions = {
  readVerdict?: () => Promise<Verdict>;
  sleep?: (milliseconds: number) => Promise<void>;
  clock?: () => number;
  log?: (record: unknown) => void;
  decrypt?: typeof decryptContent;
  readContentKey?: () => ContentKeyState;
};

export const createSearchHistoryCountryRepair = ({
  readVerdict,
  sleep = Bun.sleep,
  clock,
  log,
  decrypt = decryptContent,
  readContentKey = readContentKeyState,
}: RepairRuntimeOptions = {}): OnlineRepair => ({
  name: REPAIR_NAME,
  // Migration-owned: startup admits its durable pending checkpoint.
  introducedBy: INTRODUCED_BY,
  needsIndexes: ["search_history_entries_legacy_documents_pending_idx"],
  readCompletion,
  repair: async (connection) => {
    const contentKey = readContentKey();
    const runtime = createBackfillRuntime({
      slotPriority: { kind: "backfill" },
      name: REPAIR_NAME,
      tableName: "search_history_entries",
      initialSize: BATCH,
      config: loadGateHealthConfig(),
      connection,
      readVerdict,
      clock,
      log,
    });
    const subject = createSafeId<"systemScriptRun">();
    try {
      const pass = await runBackfillPass({
        holdPolicy: "propagate",
        sleep,
        step: async () =>
          await runtime.step(async ({ tx, size, cursor }) => {
            // Without the key, record the checkpoint and leave every legacy
            // row pending; readCompletion then reads the repair as pending.
            if (contentKey === CONTENT_KEY.unavailable) {
              return { cursor: null, done: true, value: 0 };
            }
            const rows = (
              await querySearchHistoryCountryRepairBatch({
                connection: tx,
                cursor,
                size: Math.min(size, BATCH),
              })
            ).map(decodeLegacyRow);
            if (rows.length === 0) {
              return { cursor: null, done: true, value: 0 };
            }
            // AES/HKDF is local CPU work; no network call occurs in this bounded transaction.
            const classified = await Promise.all(
              rows.map(async ({ id, organizationId, ciphertext, iv }) => {
                const plaintext = await Result.tryPromise({
                  try: async () =>
                    await decrypt(
                      brandPersistedOrganizationId(organizationId),
                      ciphertext,
                      iv,
                    ),
                  catch: (cause: unknown) => cause,
                });
                if (
                  plaintext.isErr() &&
                  (!(plaintext.error instanceof DOMException) ||
                    plaintext.error.name !== "OperationError")
                ) {
                  // AES-GCM authentication failures need row review. A wrong
                  // configured key looks identical, so retain the encrypted
                  // row; missing key, HKDF and runtime failures still retry.
                  throw plaintext.error;
                }
                return {
                  id,
                  organizationId,
                  country: plaintext.isOk()
                    ? countryOfLegacyDocument(plaintext.value)
                    : null,
                };
              }),
            );
            // One JSON parameter keeps the statement text the same for every
            // batch size.
            const parameters: OnlineMigrationParam[] = [
              JSON.stringify(
                classified.map(({ id, organizationId, country }) => ({
                  id,
                  organization_id: organizationId,
                  country,
                })),
              ),
            ];
            await tx.query(
              `UPDATE public.search_history_entries AS entry
                  SET country = classified.country,
                      country_used_at = CASE WHEN classified.country IS NULL THEN entry.country_used_at ELSE COALESCE(entry.country_used_at, entry.last_used_at) END,
                      country_repair_failed_at = CASE
                        WHEN classified.country IS NULL THEN clock_timestamp()
                        ELSE NULL
                      END
                 FROM jsonb_to_recordset($1::text::jsonb) AS classified(id uuid, organization_id varchar, country varchar)
                WHERE entry.id = classified.id
                  AND entry.organization_id = classified.organization_id
                  AND entry.country IS NULL
                  AND entry.country_repair_failed_at IS NULL`,
              parameters,
            );
            const audit = systemAuditRow(AUDIT_ACTOR, {
              subject,
              counts: {
                classified: classified.filter(({ country }) => country !== null)
                  .length,
                unclassifiable: classified.filter(
                  ({ country }) => country === null,
                ).length,
              },
            });
            if (audit === null) {
              return panic("Nonempty country repair batch has no audit row");
            }
            await tx.query(
              "INSERT INTO public.system_audit_runs (id, actor, subject, counts) VALUES ($1::uuid, $2, $3, $4::text::jsonb)",
              [
                audit.id,
                audit.actor,
                audit.subject,
                JSON.stringify(audit.counts),
              ],
            );
            return {
              cursor: rows.at(-1)?.id ?? null,
              done: false,
              value: rows.length,
            };
          }),
      });
      if (pass.isErr()) {
        throw pass.error;
      }
      return { type: "complete" };
    } finally {
      await runtime.close();
    }
  },
});

export const SEARCH_HISTORY_COUNTRY_REPAIR = createSearchHistoryCountryRepair();
