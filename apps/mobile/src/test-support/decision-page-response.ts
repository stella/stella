import { panic, Result } from "better-result";
import * as v from "valibot";

import { readDecision } from "../state/case-law";
import { plainTextBlocks, readerBlocks } from "../state/decision-document";
import { decisionPage } from "../state/decision-page";

// Runs in the mobile workspace so its actual HTTP boundary and reader are
// exercised against the synthetic API response supplied on standard input.
const response: unknown = await Bun.stdin.json();
const { id, headnote } = v.parse(
  v.object({
    id: v.string(),
    headnote: v.variant("type", [
      v.object({ type: v.literal("present"), text: v.string() }),
      v.object({ type: v.literal("absent") }),
    ]),
  }),
  response,
);
const result = await readDecision({
  decisionId: id,
  serverUrl: "https://example.test",
  fetch: async () => await Promise.resolve(Response.json(response)),
});
if (Result.isError(result)) {
  panic("Expected the API response builder's mobile response to parse");
}
const decision = result.value;
const page = decisionPage({
  decision,
  decided: null,
  labels: {
    headnote: "Headnote",
    openSource: "Source",
    textUnavailable: "Body unavailable",
  },
});
const owners = page.blocks.map((block) => ({
  id: block.id,
  text:
    block.kind === "table"
      ? block.rows
          .map((row) => row.cells.map((cell) => cell.text).join(" "))
          .join("\n")
      : block.runs.map((run) => run.text).join(""),
}));
process.stdout.write(
  JSON.stringify({
    page,
    owners,
    wireHeadnote:
      headnote.type === "present" ? headnote.text.trim() || null : null,
    previousBlocks:
      decision.blocks === null
        ? plainTextBlocks(decision.fulltext ?? "")
        : readerBlocks(decision.blocks, decision.sourceUrl),
  }),
);
