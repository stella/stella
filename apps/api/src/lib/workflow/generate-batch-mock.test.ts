import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import { generateBatchMock } from "@/api/lib/workflow/generate-batch-mock";
import type { InputFieldRow } from "@/api/lib/workflow/generate-batch-shared";
import type { AIBatchProperty } from "@/api/lib/workflow/get-execution-plan";
import { testUsageMetering } from "@/api/tests/helpers/model-analytics";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";

const organizationId = toSafeId<"organization">("org_test");
const inputId = toSafeId<"property">("input");
const markedId = toSafeId<"property">("marked");
const otherId = toSafeId<"property">("other");

const inputField: InputFieldRow = {
  id: toSafeId<"field">("field_input"),
  propertyId: inputId,
  content: { version: 1, type: "text", value: "Lease" },
  aiSettlement: null,
};

const textColumn = (
  id: AIBatchProperty["id"],
  prompt: string,
): AIBatchProperty => ({
  id,
  status: "stale",
  answerShape: "value",
  content: { version: 1, type: "text" },
  dependencies: [{ dependsOnPropertyId: inputId, condition: null }],
  tool: { version: 1, type: "ai-model", prompt },
});

test("the stand-in words the answer of the marked column alone", async () => {
  const { aiResults } = Result.unwrap(
    await generateBatchMock({
      usageMetering: {
        ...testUsageMetering(),
        organizationId,
        workspaceId: toSafeId<"workspace">("workspace_test"),
      },
      abortSignal: new AbortController().signal,
      admission: testModelAdmission(organizationId),
      batch: {
        id: "batch",
        inputs: [inputId],
        properties: [
          textColumn(markedId, "Notice period? journey:table-review"),
          textColumn(otherId, "Notice period? table-review"),
        ],
      },
      reading: { inputFields: [inputField], documentTypes: null },
      entityVersionId: toSafeId<"entityVersion">("entity_version"),
      managedAIResidency: "eu",
      organizationId,
      promptCachingEnabled: false,
      scopedDb: scopedDbDouble(async () => []),
      serviceTier: "standard",
      workspaceId: toSafeId<"workspace">("workspace_test"),
    }),
  );

  expect(aiResults).toHaveLength(2);
  const marked =
    aiResults.find(({ propertyId }) => propertyId === markedId) ??
    panic("The marked column has no answer");
  expect(marked.content).toEqual({
    type: "text",
    version: 1,
    value: `Thirty days written notice required. Reading ${marked.fieldId}.`,
  });
  expect(
    aiResults.find(({ propertyId }) => propertyId === otherId)?.content,
  ).toEqual({
    type: "text",
    version: 1,
    value: expect.stringMatching(
      /^Lease \+ (?:review|document|record|client|agreement)$/u,
    ),
  });
});
