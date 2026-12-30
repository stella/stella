/**
 * Adapter health checks.
 *
 * Verifies each registered adapter can still fetch data
 * from its source and that results have the expected
 * shape. Run periodically (e.g. daily cron) to detect
 * broken adapters before users notice.
 *
 * Usage:
 *   bun run apps/api/src/handlers/case-law/ingestion/adapters/health-check.ts
 *
 * Or import `checkAdapterHealth` / `checkAllAdapters`
 * for use in tests or monitoring endpoints.
 */

import { Result } from "better-result";
import { inspect } from "node:util";

import {
  adapterSourceControls,
  isOptInAdapterInactive,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import type {
  IngestionResult,
  SourceAdapter,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { planIdentityFailures } from "@stll/case-law-ingestion-core/item-build-failure";
import {
  assertRegisteredPublisherGate,
  type RegisteredPublisherGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { sanitizeErrorForOutput } from "@stll/errors";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { readIngestionAdapterActivation } from "@/api/env-ingestion";
import {
  ADAPTER_MODULES,
  loadAdapterByKey,
} from "@/api/handlers/case-law/ingestion/adapters/adapter-registry-lazy";
import { runStandalonePublisherProbe } from "@/api/handlers/case-law/ingestion/standalone-publisher-probe";
import { ConfigurationError } from "@/api/lib/errors/tagged-errors";
import { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";

const writeStdoutLine = (message = ""): void => {
  process.stdout.write(`${message}\n`);
};

type LoadResult =
  | { adapter: SourceAdapter; key: string }
  | { key: string; importError: unknown };

type FleetHealthOptions = {
  activation?: ReturnType<typeof readIngestionAdapterActivation>;
  loadAdapter?: typeof loadAdapterByKey;
};

const loadAllAdapters = async ({
  activation,
  loadAdapter,
}: Required<FleetHealthOptions>): Promise<LoadResult[]> =>
  await Promise.all(
    Object.keys(ADAPTER_MODULES)
      // An adapter with declared source controls is read only through its
      // controlled source row, never by a fleet probe.
      .filter(
        (key) =>
          !isOptInAdapterInactive(key, activation) &&
          adapterSourceControls(key) === undefined,
      )
      .map(async (key): Promise<LoadResult> => {
        try {
          const adapter = await loadAdapter(key);
          if (adapter) {
            return { adapter, key };
          }
          return {
            key,
            importError: "Module loaded but no SourceAdapter export found",
          };
        } catch (error) {
          return {
            key,
            importError: error,
          };
        }
      }),
  );

export type FieldCheck = {
  field: string;
  present: number;
  missing: number;
  /** Example values (first 3 non-empty). */
  examples: string[];
};

export type HealthResult = {
  key: string;
  name: string;
  status: "healthy" | "degraded" | "down";
  decisionCount: number;
  hasNextCursor: boolean;
  fields: FieldCheck[];
  durationMs: number;
  error?: unknown;
};

/** Fields that every decision must have. */
const REQUIRED_FIELDS: (keyof IngestionResult)[] = [
  "caseNumber",
  "court",
  "country",
  "language",
  "rawHash",
];

/** Fields that should be present on most decisions. */
const EXPECTED_FIELDS: (keyof IngestionResult)[] = [
  "decisionDate",
  "sourceUrl",
];

/** Fields that are valuable but not always available. */
const OPTIONAL_FIELDS: (keyof IngestionResult)[] = [
  "ecli",
  "fulltext",
  "decisionType",
];

const ALL_CHECKED_FIELDS = [
  ...REQUIRED_FIELDS,
  ...EXPECTED_FIELDS,
  ...OPTIONAL_FIELDS,
];

const checkField = (
  decisions: IngestionResult[],
  field: keyof IngestionResult,
): FieldCheck => {
  let present = 0;
  let missing = 0;
  const examples: string[] = [];

  for (const d of decisions) {
    const val = d[field];
    if (val !== undefined && val !== "") {
      present++;
      if (examples.length < 3) {
        const str =
          typeof val === "string"
            ? val.slice(0, 80)
            : JSON.stringify(val).slice(0, 80);
        examples.push(str);
      }
    } else {
      missing++;
    }
  }

  return { field, present, missing, examples };
};

type AdapterHealthOptions = {
  /** The gate this process registered; its publisher requests wait on it. */
  publisherGate: RegisteredPublisherGate;
  timeoutMs?: number | undefined;
  activation?: ReturnType<typeof readIngestionAdapterActivation>;
};

/**
 * Run a health check on a single adapter.
 *
 * Calls fetchPage(null, {}) with a timeout and
 * validates the response shape.
 */
export const checkAdapterHealth = async (
  adapter: SourceAdapter,
  {
    publisherGate,
    timeoutMs = 60_000,
    activation = readIngestionAdapterActivation(),
  }: AdapterHealthOptions,
): Promise<HealthResult> => {
  assertRegisteredPublisherGate(publisherGate);
  const start = performance.now();
  if (isOptInAdapterInactive(adapter.key, activation)) {
    return {
      key: adapter.key,
      name: adapter.name,
      status: "down",
      decisionCount: 0,
      hasNextCursor: false,
      fields: [],
      durationMs: Math.round(performance.now() - start),
      error: new ConfigurationError({
        message: `Adapter is inactive: ${adapter.key}`,
      }),
    };
  }

  // Its publisher is read only through a source row that carries the
  // declared controls, which this check has none of.
  if (adapterSourceControls(adapter.key) !== undefined) {
    return {
      key: adapter.key,
      name: adapter.name,
      status: "down",
      decisionCount: 0,
      hasNextCursor: false,
      fields: [],
      durationMs: Math.round(performance.now() - start),
      error: new ConfigurationError({
        message: `Adapter reads its publisher only through a controlled source cycle: ${adapter.key}`,
      }),
    };
  }

  try {
    const minimumHoldMs = adapter.reconciliation.publisherRefusalHoldMs;
    const result =
      minimumHoldMs === undefined
        ? await adapter.fetchPage(null, {}, AbortSignal.timeout(timeoutMs))
        : Result.flatten(
            await runStandalonePublisherProbe({
              publisherGate,
              adapterKey: adapter.key,
              minimumHoldMs,
              probe: async () =>
                await adapter.fetchPage(
                  null,
                  {},
                  AbortSignal.timeout(timeoutMs),
                ),
            }),
          );

    const durationMs = Math.round(performance.now() - start);

    if (result.isErr()) {
      return {
        key: adapter.key,
        name: adapter.name,
        status: "down",
        decisionCount: 0,
        hasNextCursor: false,
        fields: [],
        durationMs,
        error: result.error,
      };
    }

    const page = result.unwrap(
      "Adapter page result was checked for a health-check error",
    );
    const { ready, stop } = planIdentityFailures(page.decisions);
    const fields = ALL_CHECKED_FIELDS.map((f) => checkField(ready, f));

    // Determine status
    const requiredOk = REQUIRED_FIELDS.every((f) => {
      const check = fields.find((c) => c.field === f);
      return check?.missing === 0;
    });

    let status: HealthResult["status"] = "degraded";
    if (stop || ready.length === 0) {
      status = "down";
    } else if (requiredOk) {
      status = "healthy";
    }

    return {
      key: adapter.key,
      name: adapter.name,
      status,
      decisionCount: ready.length,
      hasNextCursor: page.nextCursor !== null,
      fields,
      durationMs,
    };
  } catch (error) {
    return {
      key: adapter.key,
      name: adapter.name,
      status: "down",
      decisionCount: 0,
      hasNextCursor: false,
      fields: [],
      durationMs: Math.round(performance.now() - start),
      error,
    };
  }
};

/** Run health checks on registered adapters, subject to opt-in for publishers that require it. */
export const checkAllAdapters = async ({
  publisherGate,
  timeoutMs = 60_000,
  activation = readIngestionAdapterActivation(),
  loadAdapter = loadAdapterByKey,
}: AdapterHealthOptions & FleetHealthOptions): Promise<HealthResult[]> => {
  const loaded = await loadAllAdapters({ activation, loadAdapter });
  const results: HealthResult[] = [];

  for (const entry of loaded) {
    if ("importError" in entry) {
      results.push({
        key: entry.key,
        name: entry.key,
        status: "down",
        decisionCount: 0,
        hasNextCursor: false,
        fields: [],
        durationMs: 0,
        error: entry.importError,
      });
      continue;
    }

    // db-await-in-loop: probe one publisher at a time and release its source lease before probing the next
    const result = await checkAdapterHealth(entry.adapter, {
      publisherGate,
      timeoutMs,
      activation,
    });
    results.push(result);
  }

  return results;
};

/** Format health results as a human-readable report. */
export const formatHealthReport = (
  results: readonly HealthResult[],
): string => {
  const lines: string[] = ["=== Adapter Health Report ===", ""];

  for (const r of results) {
    let icon = "FAIL";
    if (r.status === "healthy") {
      icon = "OK";
    } else if (r.status === "degraded") {
      icon = "WARN";
    }

    lines.push(`[${icon}] ${r.key} (${r.name})`);
    lines.push(
      `  Decisions: ${r.decisionCount} | ` +
        `Cursor: ${r.hasNextCursor ? "yes" : "no"} | ` +
        `Time: ${r.durationMs}ms`,
    );

    if (r.error !== undefined) {
      lines.push(`  Error: ${inspect(sanitizeErrorForOutput(r.error))}`);
    }

    // Show field coverage
    for (const f of r.fields) {
      if (f.missing > 0) {
        const pct = Math.round((f.present / (f.present + f.missing)) * 100);
        lines.push(
          `  ${f.field}: ${pct}% (${f.present}/${f.present + f.missing})`,
        );
      }
    }

    lines.push("");
  }

  const healthy = results.filter((r) => r.status === "healthy").length;
  const total = results.length;
  lines.push(`${healthy}/${total} adapters healthy`);

  return lines.join("\n");
};

// Run as standalone script
if (import.meta.main) {
  const publisherGate = registerSharedPublisherGate();
  await runScriptWithErrorOutput(async () => {
    writeStdoutLine("Running adapter health checks...");
    writeStdoutLine();
    const results = await checkAllAdapters({ publisherGate });
    writeStdoutLine(formatHealthReport(results));
    const failed = results.filter(
      (r) => r.status === "down" || r.status === "degraded",
    );
    if (failed.length > 0) {
      process.exit(1);
    }
  });
}
