import { Result } from "better-result";
import * as v from "valibot";

import { readDecision } from "../state/case-law";
import { plainTextBlocks, readerBlocks } from "../state/decision-document";
import { decisionPage } from "../state/decision-page";

// Runs in the mobile workspace so its actual HTTP boundary and reader are
// exercised against the synthetic API response supplied on standard input.
const diagnosticPathKey = (key: unknown): string | number => {
  if (typeof key === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u.test(key)) {
    return key;
  }
  if (typeof key === "number") {
    return key;
  }
  return "[key]";
};

const response: unknown = await Bun.stdin.json();
const { id } = v.parse(v.object({ id: v.string() }), response);
const result = await readDecision({
  decisionId: id,
  serverUrl: "https://example.test",
  fetch: async () => await Promise.resolve(Response.json(response)),
});
if (Result.isError(result)) {
  const cause = result.error.cause;
  const error = {
    errorType: result.error._tag,
    reason: result.error.message,
    status: result.error.status,
    causeType: cause instanceof Error ? cause.name : typeof cause,
    issues: v.isValiError(cause)
      ? cause.issues.map((issue) => ({
          kind: issue.kind,
          type: issue.type,
          path: issue.path?.map((part) => diagnosticPathKey(part.key)),
        }))
      : [],
  };
  process.stderr.write(
    `${JSON.stringify({ diagnostic: "actual-mobile-read-error", ...error })}\n`,
  );
  process.stdout.write(JSON.stringify({ kind: "error", error }));
} else {
  const suppliedHeadnote = v.safeParse(
    v.object({
      headnote: v.object({ type: v.literal("present"), text: v.string() }),
    }),
    response,
  );
  const wireHeadnote = suppliedHeadnote.success
    ? suppliedHeadnote.output.headnote.text.trim() || null
    : null;
  const decision = result.value;
  const page = decisionPage({
    decision,
    decided: null,
    labels: {
      headnote: "Headnote",
      courtSentencesReadFailed: "Sentences unreadable",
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
      wireHeadnote,
      previousBlocks:
        decision.blocks === null
          ? plainTextBlocks(decision.fulltext ?? "")
          : readerBlocks(decision.blocks, decision.sourceUrl),
    }),
  );
}
