import { describe, expect, test } from "bun:test";

import { buildChatUrl, buildSavedEmailUrl } from "@/lib/saved-email-url";

describe("buildSavedEmailUrl", () => {
  test("targets the existing document route and exact saved file field", () => {
    expect(
      buildSavedEmailUrl({
        baseUrl: "https://app.stll.example",
        entityId: "message-id",
        fieldId: "file-field-id",
        workspaceId: "matter-id",
      }),
    ).toBe(
      "https://app.stll.example/workspaces/matter-id/all/document?entity=message-id&field=file-field-id",
    );
  });

  test("falls back to the matter when the file field is unknown", () => {
    expect(
      buildSavedEmailUrl({
        baseUrl: "https://app.stll.example",
        entityId: "message-id",
        fieldId: null,
        workspaceId: "matter-id",
      }),
    ).toBe("https://app.stll.example/workspaces/matter-id");
  });
});

test("a new skill chat carries just its selection and matter", () => {
  const chat = {
    id: "b".repeat(64),
    workspaceId: "00000000-0000-4000-8000-000000000033",
    subject: "Private message",
    body: "Draft",
  };
  expect(buildChatUrl("https://app.stll.example/?other=value", chat)).toBe(
    `https://app.stll.example/chat/new?skill=${chat.id}&matter=${chat.workspaceId}`,
  );
});
