import { Result } from "better-result";

import {
  adapterSourceControls,
  isOptInAdapterInactive,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import type { SyncPage } from "@stll/case-law-ingestion-core/ingestion-types";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { printError } from "@stll/errors";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";
// parser-output-unchanged: fixture provenance hashes the same captured bytes through the Bun owner.
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
/**
 * Update adapter test fixtures from live APIs.
 *
 * Records a fresh first-page response from each adapter
 * and saves it to __fixtures__/current/ for use in unit tests,
 * beside the `.provenance.json` sidecar pinning its bytes.
 * Run this periodically (or after a source changes) to
 * keep fixtures in sync with real API responses.
 *
 * Usage:
 *   bun run apps/api/src/tests/case-law/update-adapter-fixtures.ts
 *   bun run apps/api/src/tests/case-law/update-adapter-fixtures.ts --adapter sk-courts
 */
import { Temporal } from "@stll/time";

import { readIngestionAdapterActivation } from "@/api/env-ingestion";
import {
  listAdapterKeys,
  loadAdapterByKey,
} from "@/api/handlers/case-law/ingestion/adapters/adapter-registry-lazy";
import { runStandalonePublisherProbe } from "@/api/handlers/case-law/ingestion/standalone-publisher-probe";
import { encodeGzipJson } from "@/api/lib/gzip-json";
import { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";
import { currentPageFilename } from "@/api/tests/case-law/page-fixtures";
import {
  formatProvenance,
  provenancePathOf,
} from "@/api/tests/fixture-provenance";

export const hashAdapterFixtureBytes = (bytes: Uint8Array) =>
  hashSha256Hex(bytes);

const FIXTURES_DIR = new URL(
  "../../handlers/case-law/ingestion/adapters/__fixtures__/",
  import.meta.url,
);

const writeStdoutLine = (message = ""): void => {
  process.stdout.write(`${message}\n`);
};

const writeStderrLine = (message = ""): void => {
  process.stderr.write(`${message}\n`);
};

type FixtureRecord = {
  /** Adapter key. */
  adapter: string;
  /** ISO timestamp of recording. */
  recordedAt: string;
  /** Raw fetchPage result (serialized SyncPage). */
  page: SyncPage;
};

/**
 * Write the fixture and the sidecar that pins its bytes.
 *
 * `fixture-provenance.test.ts` rehashes every capture on every run, so a
 * refresh that rewrote only the archive would leave the sidecar naming
 * bytes that no longer exist. The two are written together for the same
 * reason the guard exists: they can never be committed apart.
 */
const writeFixture = async (
  adapter: string,
  data: FixtureRecord,
  sourceUrl: string,
): Promise<string> => {
  const filename = currentPageFilename(adapter);
  const bytes = encodeGzipJson(data);
  await Promise.all([
    Bun.write(new URL(filename, FIXTURES_DIR), bytes),
    Bun.write(
      new URL(provenancePathOf(filename), FIXTURES_DIR),
      formatProvenance({
        capture: "recorded",
        sha256: hashAdapterFixtureBytes(bytes),
        sourceUrl,
        capturedAt: data.recordedAt,
      }),
    ),
  ]);
  return filename;
};

const updateAdapter = async (
  adapterKey: string,
  activation = readIngestionAdapterActivation(),
): Promise<{ filename: string; count: number } | { error: unknown }> => {
  try {
    const adapter = await loadAdapterByKey(adapterKey);

    if (!adapter) {
      return { error: `Unknown adapter: ${adapterKey}` };
    }
    if (isOptInAdapterInactive(adapterKey, activation)) {
      return { error: `Adapter is inactive: ${adapterKey}` };
    }
    if (adapterSourceControls(adapterKey) !== undefined) {
      return {
        error: `Adapter reads its publisher only through a controlled source cycle: ${adapterKey}`,
      };
    }
    // A RIS page can require two serial detail reads per decision. At six
    // admitted requests per minute, 100 decisions need over half an hour.
    // The recorder keeps the publisher's per-request limits and pacing.
    const fetchTimeoutMs = 40 * 60_000;
    const minimumHoldMs = adapter.reconciliation.publisherRefusalHoldMs;
    const result =
      minimumHoldMs === undefined
        ? await adapter.fetchPage(null, {}, AbortSignal.timeout(fetchTimeoutMs))
        : Result.flatten(
            await runStandalonePublisherProbe({
              publisherGate: getPublisherRequestGate(),
              adapterKey,
              minimumHoldMs,
              probe: async () =>
                await adapter.fetchPage(
                  null,
                  {},
                  AbortSignal.timeout(fetchTimeoutMs),
                ),
            }),
          );

    if (result.isErr()) {
      return {
        error: result.error,
      };
    }

    const page = result.unwrap(
      "Adapter page result was checked for an ingestion error",
    );

    // Only the adapter can say which of its requests served the listing:
    // a session bootstrap, a search POST and a per-decision fetch look
    // alike from outside, and a sidecar citing the wrong one reads as
    // verified provenance forever after.
    if (page.decisions.length === 0) {
      return {
        error: `${adapterKey}: refusing to replace a recording with an empty page`,
      };
    }
    if (page.sourceUrl === undefined) {
      return {
        error: `${adapterKey}: page names no listing request to cite as a source`,
      };
    }
    const record: FixtureRecord = {
      adapter: adapterKey,
      recordedAt: Temporal.Now.instant().toString({
        fractionalSecondDigits: 3,
      }),
      page,
    };

    const filename = await writeFixture(adapterKey, record, page.sourceUrl);
    return { filename, count: page.decisions.length };
  } catch (error) {
    return {
      error,
    };
  }
};

export const fixtureRefreshKeys = (
  target: string | undefined,
  activation = readIngestionAdapterActivation(),
) =>
  listAdapterKeys().filter(
    (key) =>
      // A fleet refresh leaves out adapters read only through a controlled
      // source row; naming one still reports why it is not captured.
      (target === undefined
        ? adapterSourceControls(key) === undefined
        : key === target) && !isOptInAdapterInactive(key, activation),
  );

// CLI entry point
if (import.meta.main) {
  registerSharedPublisherGate();
  await runScriptWithErrorOutput(async () => {
    const args = process.argv.slice(2);
    const adapterFlag = args.indexOf("--adapter");
    const rawTarget = adapterFlag !== -1 ? args[adapterFlag + 1] : undefined;

    const activation = readIngestionAdapterActivation();
    const allKeys = fixtureRefreshKeys(undefined, activation);

    if (adapterFlag !== -1 && !rawTarget) {
      writeStderrLine("--adapter requires a value");
      writeStderrLine(`Available: ${allKeys.join(", ")}`);
      process.exit(1);
    }

    const targetAdapter = rawTarget;
    const keysToUpdate = fixtureRefreshKeys(targetAdapter, activation);

    if (keysToUpdate.length === 0) {
      if (targetAdapter === undefined) {
        writeStderrLine("No adapters registered");
      } else if (isOptInAdapterInactive(targetAdapter, activation)) {
        writeStderrLine(`No active adapter: ${targetAdapter}`);
      } else {
        writeStderrLine(`Unknown adapter: ${targetAdapter}`);
      }
      writeStderrLine(`Available: ${allKeys.join(", ")}`);
      process.exit(1);
    }

    writeStdoutLine(
      `Updating fixtures for ${keysToUpdate.length} adapter(s)...`,
    );
    writeStdoutLine();

    let failures = 0;
    for (const [i, key] of keysToUpdate.entries()) {
      process.stdout.write(`  ${key}... `);
      const result = await updateAdapter(key, activation);

      if ("error" in result) {
        printError("Fixture update failed", {
          adapterKey: key,
          error: result.error,
        });
        failures++;
      } else {
        writeStdoutLine(`OK (${result.count} decisions → ${result.filename})`);
      }

      // Rate limit between adapters
      if (i < keysToUpdate.length - 1) {
        await Bun.sleep(2000);
      }
    }

    writeStdoutLine(
      `\n${keysToUpdate.length - failures}/${keysToUpdate.length} updated`,
    );
    if (failures > 0) {
      process.exit(1);
    }
  });
}

export { updateAdapter };
