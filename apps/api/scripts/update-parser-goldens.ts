// Offline developer tool: load the API test-environment baseline before API
// modules validate env at import time. Never weakens strict mode for any
// server process.
import "@/api/tests/setup-env";

import { parseArgs } from "node:util";

import { markPublisherGateTestRunner } from "@stll/case-law-adapters/publisher-gate-fixture-state";
import { PARSER_VERSIONS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { registerPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";

import { listAdapters } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { writeParserFingerprint } from "@/api/handlers/case-law/ingestion/adapters/replay-parser-fingerprints";
import { PARSER_PARITY_MANIFEST } from "@/api/handlers/case-law/ingestion/parsers/parity-manifest";
import { CASE_LAW_CONFORMANCE_FIXTURES } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import {
  buildCaseLawFixture,
  parityGoldenUrl,
  parserParityOutput,
  replayParserFingerprint,
} from "@/api/tests/helpers/case-law-parity";

// Adapter fixtures answer over HTTP without a corpus row, as under bun test.
markPublisherGateTestRunner();
registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    source: { type: "string" },
  },
  strict: true,
  allowPositionals: false,
});

const sourceArg = values.source;
const selectedSource = sourceArg?.trim();
const adapters = listAdapters();

if (
  sourceArg !== undefined &&
  (selectedSource === undefined || selectedSource.length === 0)
) {
  process.stderr.write(
    `--source must name a known adapter source. Known sources: ${adapters.map((a) => a.key).join(", ")}\n`,
  );
  process.exit(1);
}

const targetAdapters =
  selectedSource === undefined
    ? adapters
    : adapters.filter((adapter) => adapter.key === selectedSource);

if (selectedSource !== undefined && targetAdapters.length === 0) {
  process.stderr.write(
    `Unknown adapter source "${selectedSource}". Known sources: ${adapters.map((a) => a.key).join(", ")}\n`,
  );
  process.exit(1);
}

const targetManifest =
  selectedSource === undefined
    ? PARSER_PARITY_MANIFEST
    : PARSER_PARITY_MANIFEST.filter(
        (entry) => entry.adapterKey === selectedSource,
      );

for (const entry of targetManifest) {
  const output = await parserParityOutput(entry);
  await Bun.write(
    parityGoldenUrl(entry),
    `${JSON.stringify(output, null, 2)}\n`,
  );
  process.stdout.write(`updated ${entry.fixture}\n`);
}

for (const adapter of targetAdapters) {
  const fixture = CASE_LAW_CONFORMANCE_FIXTURES[adapter.key];
  const decision = await buildCaseLawFixture(fixture());
  await writeParserFingerprint({
    key: adapter.key,
    fingerprint: {
      version: PARSER_VERSIONS[adapter.key],
      fingerprint: replayParserFingerprint(decision),
    },
  });
}
process.stdout.write(
  selectedSource !== undefined && selectedSource.length > 0
    ? `updated replay parser fingerprint for ${selectedSource}\n`
    : "updated replay parser fingerprints\n",
);
