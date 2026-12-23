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

for (const entry of PARSER_PARITY_MANIFEST) {
  const output = await parserParityOutput(entry);
  await Bun.write(
    parityGoldenUrl(entry),
    `${JSON.stringify(output, null, 2)}\n`,
  );
  process.stdout.write(`updated ${entry.fixture}\n`);
}

for (const adapter of listAdapters()) {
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
process.stdout.write("updated replay parser fingerprints\n");
