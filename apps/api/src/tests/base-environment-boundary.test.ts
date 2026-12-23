import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import nodePath from "node:path";

import {
  apiSourceRoot,
  collectApiModuleGraph,
  collectWorkspaceImportGraph,
} from "@/api/tests/api-module-graph";

/**
 * What a base-environment process must not reach: the API server environment
 * (auth, email, rendering), the document-processing environment (a Redis
 * endpoint it requires, the content encryption key), and the content cipher
 * that reads the latter. Each validates at import, so reaching one from the
 * entrypoints below turns the first request into a boot failure.
 */
const FORBIDDEN_ENV_MODULES = [
  "env.ts",
  "env-document-processing-worker.ts",
  "lib/content-encryption.ts",
];

const ADAPTER_DIRECTORY = "handlers/case-law/ingestion/adapters";
const PUBLISHER_REQUEST_GATE = `${ADAPTER_DIRECTORY}/publisher-request-gate.ts`;
/** What every publisher request reads its gate from. */
const PUBLISHER_GATE_HOOK = nodePath.resolve(
  apiSourceRoot,
  "../../../packages/case-law-ingestion-core/src/publisher-request-gate-hook.ts",
);

/**
 * The adapters that reserve a publisher slot, read off the gate hook's
 * reachability rather than listed here: an adapter that starts sending requests
 * is covered by the assertions below without anyone remembering to extend a
 * list. Reachability is transitive and crosses packages, because an adapter
 * reaches the hook through the publisher client.
 */
const gatedAdapterEntrypoints = async (): Promise<string[]> => {
  const gateModule = nodePath.resolve(apiSourceRoot, PUBLISHER_REQUEST_GATE);
  const directory = nodePath.resolve(apiSourceRoot, ADAPTER_DIRECTORY);
  const candidates = (await readdir(directory)).filter(
    (entry) => entry.endsWith(".ts") && !entry.endsWith(".test.ts"),
  );
  const gated = await Promise.all(
    candidates.map(async (entry) => {
      const modulePath = nodePath.resolve(directory, entry);
      if (modulePath === gateModule) {
        return null;
      }
      const importers = await collectWorkspaceImportGraph({
        entrypoints: [modulePath],
        leaves: new Set(),
      });
      return importers.has(PUBLISHER_GATE_HOOK)
        ? `${ADAPTER_DIRECTORY}/${entry}`
        : null;
    }),
  );
  return gated.filter((entry): entry is string => entry !== null).toSorted();
};

const GATED_ADAPTER_ENTRYPOINTS = await gatedAdapterEntrypoints();

/**
 * What an entrypoint that boots with the base environment alone reaches
 * through case-law ingestion. The publisher gate imports the Redis client
 * dynamically, and a dynamic edge is still an edge: the module it names
 * validates its environment the first time the gate reserves a slot.
 */
const BASE_ENVIRONMENT_READERS = [
  "lib/redis-client.ts",
  PUBLISHER_REQUEST_GATE,
];
const BASE_ENVIRONMENT_ENTRYPOINTS = [
  ...BASE_ENVIRONMENT_READERS,
  ...GATED_ADAPTER_ENTRYPOINTS,
];

describe("modules reachable with the base environment only", () => {
  // Asserted on its own: a derivation that found no gated adapter would leave
  // every case below passing while covering nothing.
  test("the gated adapters are derived from the publisher gate hook", () => {
    expect(GATED_ADAPTER_ENTRYPOINTS.length).toBeGreaterThan(0);
  });

  // Asserted on its own too: a graph that never reaches the Redis client would
  // leave the cases below passing for the wrong reason. An adapter reads its
  // gate through the hook, so it need not reach either module.
  test.each(BASE_ENVIRONMENT_READERS)(
    "%s reads the base environment",
    async (entrypoint) => {
      const modules = await collectApiModuleGraph(
        nodePath.resolve(apiSourceRoot, entrypoint),
      );
      expect(modules).toContain(nodePath.resolve(apiSourceRoot, "env-base.ts"));
    },
  );

  test.each(BASE_ENVIRONMENT_ENTRYPOINTS)(
    "%s requires neither the API nor the document-processing environment",
    async (entrypoint) => {
      const modules = await collectApiModuleGraph(
        nodePath.resolve(apiSourceRoot, entrypoint),
      );

      for (const forbidden of FORBIDDEN_ENV_MODULES) {
        expect(modules).not.toContain(
          nodePath.resolve(apiSourceRoot, forbidden),
        );
      }
    },
  );
});
