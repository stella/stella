import { describe, expect, test } from "bun:test";

import { SHAREPOINT_REFUSAL_CODE } from "@stll/api-contract/sharepoint";
import { createTestState } from "@stll/test-state";

const testState = createTestState({ file: import.meta.path, config: {} });

testState.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { describeSuggestChangesApplyOutcome, hasAutomaticApproval } =
  await import("@/components/chat/tool-approval-card.logic");
const { isSuggestChangesApplyOutput, SUGGEST_CHANGES_TOOL_NAME } =
  await import("@/components/chat/chat-ui-tools");

const noGrants = new Set<never>();

describe("automatic tool approval", () => {
  test("uses a matching conversation grant", () => {
    expect(
      hasAutomaticApproval({
        alwaysApprovedTools: noGrants,
        canAllowInConversation: true,
        canAlwaysAllow: true,
        conversationApprovedTools: new Set(["mcp__connector__read"]),
        name: "mcp__connector__read",
      }),
    ).toBe(true);
  });

  test.each([
    "delete_matter",
    "update_organization_settings",
    SUGGEST_CHANGES_TOOL_NAME,
  ] as const)(
    "never reuses a stored grant for approve-once tool %s",
    (name) => {
      for (const grants of [
        {
          alwaysApprovedTools: new Set([name]),
          conversationApprovedTools: noGrants,
        },
        {
          alwaysApprovedTools: noGrants,
          conversationApprovedTools: new Set([name]),
        },
        {
          alwaysApprovedTools: new Set([name]),
          conversationApprovedTools: new Set([name]),
        },
      ]) {
        expect(
          hasAutomaticApproval({
            ...grants,
            canAllowInConversation: true,
            canAlwaysAllow: true,
            name,
          }),
        ).toBe(false);
      }
    },
  );
});

describe("isSuggestChangesApplyOutput", () => {
  test("tells the apply outcome from the queue envelope", () => {
    expect(
      isSuggestChangesApplyOutput({
        success: true,
        versionId: "v2",
        versionNumber: 2,
        fieldId: "f2",
        replacedFieldId: "f1",
        representation: "tracked-changes",
        applied: [],
        skipped: [],
        normalizations: [],
      }),
    ).toBe(true);
    expect(
      isSuggestChangesApplyOutput({ ok: false, error: "No document is open." }),
    ).toBe(false);
  });
});

describe("describeSuggestChangesApplyOutcome", () => {
  test("reports applied and skipped counts on success", () => {
    expect(
      describeSuggestChangesApplyOutcome({
        success: true,
        applied: [{ id: "a" }, { id: "b" }],
        representation: "tracked-changes",
        skipped: [{ id: "c" }],
      }),
    ).toEqual({
      kind: "applied",
      appliedCount: 2,
      representation: "tracked-changes",
      skippedCount: 1,
    });
  });

  test("triggers the author-name-required modal for that exact code", () => {
    expect(
      describeSuggestChangesApplyOutcome({
        success: false,
        code: "author_name_required",
        message: "Set a preferred name before using automatic document edits.",
      }),
    ).toEqual({
      kind: "author-name-required",
      message: "Set a preferred name before using automatic document edits.",
    });
  });

  test("reports a SharePoint refusal by its code", () => {
    expect(
      describeSuggestChangesApplyOutcome({
        success: false,
        code: SHAREPOINT_REFUSAL_CODE.remoteLocked,
        message: "The document is open or locked outside the app.",
      }),
    ).toEqual({
      kind: "sharepoint-refused",
      code: SHAREPOINT_REFUSAL_CODE.remoteLocked,
    });
  });

  test("renders nothing for an unrecognized failure code", () => {
    expect(
      describeSuggestChangesApplyOutcome({
        success: false,
        code: "some_other_code",
        message: "unused",
      }),
    ).toBeNull();
  });
});
