import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { fixedPromptSection } from "@/api/handlers/chat/prompt-sections";
import { loadTurnPromptSources } from "@/api/handlers/chat/turn-prompt-sources";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";

let analytics: ReturnType<typeof installRecordingAnalytics>;
beforeEach(() => {
  analytics = installRecordingAnalytics();
});
afterEach(() => analytics.restore());

const REQUESTED_SKILLS = {
  section: fixedPromptSection("requestedSkills", "Requested skill content"),
  uses: [],
};
const failure = new DatabaseError({ message: "Prompt source unavailable" });

describe("turn prompt source requirements", () => {
  test.each(["returned", "thrown"] as const)(
    "optional %s failures omit enrichment and preserve required content",
    async (mode) => {
      const result = await loadTurnPromptSources({
        requestedSkills: {
          type: "required",
          load: async () => Result.ok(REQUESTED_SKILLS),
        },
        connectorCatalog: {
          type: "optional",
          load: async () => {
            if (mode === "thrown") {
              throw failure;
            }
            return Result.err(failure);
          },
        },
      });
      expect(result).toEqual(
        Result.ok({
          requestedSkills: REQUESTED_SKILLS,
          connectableConnectors: undefined,
        }),
      );
      expect(analytics.exceptions()).toHaveLength(1);
    },
  );

  test.each(["returned", "thrown"] as const)(
    "required %s failures still fail prompt loading",
    async (mode) => {
      const result = await loadTurnPromptSources({
        requestedSkills: {
          type: "required",
          load: async () => {
            if (mode === "thrown") {
              throw failure;
            }
            return Result.err(failure);
          },
        },
        connectorCatalog: {
          type: "optional",
          load: async () => Result.ok(undefined),
        },
      });
      expect(result.isErr()).toBe(true);
    },
  );
});
