import { panic, Result } from "better-result";
import * as v from "valibot";

import { readDecision } from "../src/state/case-law";
import { plainTextBlocks, readerBlocks } from "../src/state/decision-document";
import { decisionPage } from "../src/state/decision-page";

// Runs in the mobile workspace so its actual HTTP boundary and reader are
// exercised against the synthetic API response supplied on standard input.
const response: unknown = await Bun.stdin.json();
const { id } = v.parse(v.object({ id: v.string() }), response);
const result = await readDecision({
  decisionId: id,
  serverUrl: "https://example.test",
  fetch: async () => await Promise.resolve(Response.json(response)),
});
if (Result.isError(result)) {
  panic("Expected the API response builder's mobile response to parse");
}
const decision = result.value;
process.stdout.write(
  JSON.stringify({
    page: decisionPage({
      decision,
      decided: null,
      labels: {
        headnote: "Headnote",
        openSource: "Source",
        textUnavailable: "Body unavailable",
      },
    }),
    previousBlocks:
      decision.blocks === null
        ? plainTextBlocks(decision.fulltext ?? "")
        : readerBlocks(decision.blocks, decision.sourceUrl),
  }),
);
