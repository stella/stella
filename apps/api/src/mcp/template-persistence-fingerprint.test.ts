import { describe, expect, test } from "bun:test";

import { withEarlierInputNames } from "@/api/mcp/deprecated-aliases";
import { fingerprintTemplatePersistenceRequest } from "@/api/mcp/template-persistence";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const DOCUMENT_ID = "00000000-0000-4000-8000-000000000002";
const TEMPLATE_ID = "00000000-0000-4000-8000-000000000003";

describe("template persistence fingerprint across an input rename", () => {
  test("a retry under the current name matches a receipt stored under the earlier one", () => {
    const current = {
      action: "create_version",
      document_id: DOCUMENT_ID,
      matter_id: WORKSPACE_ID,
      template_id: TEMPLATE_ID,
      values: { "tenant.name": "ACME" },
    };
    const storedByEarlierClient = {
      action: "create_version",
      entity_id: DOCUMENT_ID,
      matter_id: WORKSPACE_ID,
      template_id: TEMPLATE_ID,
      values: { "tenant.name": "ACME" },
    };

    const earlier = withEarlierInputNames("save_filled_template", current);
    expect(earlier).toEqual(storedByEarlierClient);
    expect(
      fingerprintTemplatePersistenceRequest({
        ...earlier,
        workspaceId: WORKSPACE_ID,
      }),
    ).toBe(
      fingerprintTemplatePersistenceRequest({
        ...storedByEarlierClient,
        workspaceId: WORKSPACE_ID,
      }),
    );
    // The current spelling keeps its own fingerprint; the earlier one is an
    // extra receipt to accept, never a replacement.
    expect(
      fingerprintTemplatePersistenceRequest({
        ...current,
        workspaceId: WORKSPACE_ID,
      }),
    ).not.toBe(
      fingerprintTemplatePersistenceRequest({
        ...storedByEarlierClient,
        workspaceId: WORKSPACE_ID,
      }),
    );
  });

  test("a request without a renamed input has no earlier spelling", () => {
    expect(
      withEarlierInputNames("save_filled_template", {
        action: "create_document",
        matter_id: WORKSPACE_ID,
        template_id: TEMPLATE_ID,
      }),
    ).toBeNull();
    expect(
      withEarlierInputNames("save_filled_template", {
        action: "create_version",
        entity_id: DOCUMENT_ID,
        document_id: DOCUMENT_ID,
      }),
    ).toBeNull();
  });
});
