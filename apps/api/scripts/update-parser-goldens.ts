import { markPublisherGateTestRunner } from "@stll/case-law-adapters/publisher-gate-fixture-state";
import { PARSER_VERSIONS } from "@stll/case-law-ingestion-core/ingestion-constants";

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

for (const entry of PARSER_PARITY_MANIFEST) {
  const output = await parserParityOutput(entry);
  await Bun.write(
    parityGoldenUrl(entry),
    `${JSON.stringify(output, null, 2)}\n`,
  );
  process.stdout.write(`updated ${entry.fixture}\n`);
}

// Outside a test runner, fixture publisher requests use Redis coordination.
for (const adapter of listAdapters()) {
  const fixture = CASE_LAW_CONFORMANCE_FIXTURES[adapter.key];
  const decision = await buildCaseLawFixture(fixture());
  await writeParserFingerprint({
    key: adapter.key,
    fingerprint: {
      version: PARSER_VERSIONS[adapter.key],
      fingerprint: await replayParserFingerprint(adapter.key, decision),
    },
  });
}
process.stdout.write("updated replay parser fingerprints\n");
