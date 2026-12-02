import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import { DECISION_BODY_UNAVAILABLE_REASON } from "@stll/api-contract/case-law-text-field";

import type { projectDecisionReader } from "@/api/handlers/case-law/decisions/read-response";

/** The actual mobile HTTP parse, including a rejected response as a result. */
export const mobileCaptureOf = async (
  response: ReturnType<typeof projectDecisionReader>,
) => {
  const child = Bun.spawn(
    [process.execPath, "src/test-support/decision-page-response.ts"],
    {
      cwd: path.resolve(import.meta.dir, "../../../../mobile"),
      stdin: new Blob([JSON.stringify(response)]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) {
    panic(`Mobile response reader failed: ${error}`);
  }
  const value: unknown = JSON.parse(output);
  return v.parse(
    v.union([
      v.object({
        kind: v.literal("error"),
        error: v.object({
          errorType: v.string(),
          reason: v.string(),
          status: v.optional(v.number()),
          causeType: v.string(),
          issues: v.array(
            v.object({
              kind: v.string(),
              type: v.string(),
              path: v.optional(v.array(v.union([v.string(), v.number()]))),
            }),
          ),
        }),
      }),
      v.object({
        page: v.object({
          caseNumber: v.string(),
          details: v.array(v.string()),
          ecli: v.nullable(v.string()),
          bodyUnavailableReason: v.optional(
            v.nullable(v.enum(DECISION_BODY_UNAVAILABLE_REASON)),
          ),
          blocks: v.array(v.unknown()),
          headnote: v.nullable(
            v.object({ label: v.string(), text: v.string() }),
          ),
          unavailable: v.string(),
          source: v.nullable(v.object({ label: v.string(), href: v.string() })),
        }),
        previousBlocks: v.array(v.unknown()),
        owners: v.array(v.object({ id: v.string(), text: v.string() })),
        wireHeadnote: v.nullable(v.string()),
      }),
    ]),
    value,
  );
};

export const mobilePageOf = async (
  response: ReturnType<typeof projectDecisionReader>,
) => {
  const result = await mobileCaptureOf(response);
  if (!("page" in result)) {
    panic(`Expected a readable mobile response: ${result.error.reason}`);
  }
  return result;
};
