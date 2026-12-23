import { expect, test } from "bun:test";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import type { OwnedDeliveryFile } from "@/api/lib/file-delivery/grant";
import { mayOpenDelivery } from "@/api/lib/file-delivery/reader-rights";
import type { McpRequestContext } from "@/api/mcp/context";
import { mcpDeliveryOpener } from "@/api/mcp/delivery-opener";
import { REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION } from "@/api/mcp/reformat-into-template-tool";
import { toolDeliveryRights } from "@/api/mcp/tool-delivery-rights";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { createSelectQueryMock } from "@/api/tests/scoped-db-mock";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";

const fileUnder = (rights: OwnedDeliveryFile["rights"]): OwnedDeliveryFile => ({
  organizationId: "org_1",
  userId: "user_1",
  rights,
  source: {
    type: "temporary",
    uploadId: "00000000-0000-4000-8000-000000000002",
    workspaceId: WORKSPACE_ID,
  },
  fileName: "file.docx",
  contentType: "application/octet-stream",
  sizeBytes: 1,
  sha256: "a".repeat(64),
});
const BILLING_EXPORT = fileUnder({
  permissions: BILLING_MATTER_READ_PERMISSION,
  featureId: null,
  scopes: ["stella:billing_write"],
});
const MATTER_FILE = fileUnder({
  permissions: { workspace: ["read"] },
  featureId: null,
  scopes: ["stella:read"],
});

type Live = { role: string; billingAccess: boolean };
const OWNER: Live = { role: "owner", billingAccess: false };

const tx = (live: Live) =>
  transactionDouble({
    select: () => createSelectQueryMock([live]),
    query: { workspaces: { findMany: async () => [{ id: WORKSPACE_ID }] } },
  });

type Caller = Pick<
  McpRequestContext,
  "chatTurn" | "credentialPermissions" | "grantedScopes" | "memberRole"
>;
const ALL_SCOPES = ["stella:read", "stella:billing_write"];
const FULL_TOKEN: Caller = { memberRole: "owner", grantedScopes: ALL_SCOPES };

const opened = async (caller: Caller, live = OWNER) => {
  const opener = mcpDeliveryOpener(caller);
  return {
    billingExport: await mayOpenDelivery(tx(live), BILLING_EXPORT, opener),
    matterFile: await mayOpenDelivery(tx(live), MATTER_FILE, opener),
  };
};

test("a request opens a delivery only within its own authority", async () => {
  const both = { billingExport: true, matterFile: true };
  const matterOnly = { billingExport: false, matterFile: true };
  const neither = { billingExport: false, matterFile: false };

  expect(await opened(FULL_TOKEN)).toEqual(both);
  // A key of an owner, minted with less than the owner may do.
  expect(
    await opened({
      ...FULL_TOKEN,
      credentialPermissions: BILLING_MATTER_READ_PERMISSION,
    }),
  ).toEqual(both);
  expect(
    await opened({
      ...FULL_TOKEN,
      credentialPermissions: { workspace: ["read"] },
    }),
  ).toEqual(matterOnly);
  expect(
    await opened({
      ...FULL_TOKEN,
      credentialPermissions: { contact: ["create"] },
    }),
  ).toEqual(neither);
  // A token whose consent leaves out what the file's operation asks for.
  expect(
    await opened({ ...FULL_TOKEN, grantedScopes: ["stella:read"] }),
  ).toEqual(matterOnly);
  expect(await opened({ ...FULL_TOKEN, grantedScopes: [] })).toEqual(neither);
  // The chat runs in the person's session, which has no scopes.
  expect(
    await opened({ ...FULL_TOKEN, grantedScopes: [], chatTurn: null }),
  ).toEqual(both);
});

test("the live membership bounds a request that was granted more", async () => {
  expect(
    await opened(FULL_TOKEN, { role: "member", billingAccess: false }),
  ).toEqual({ billingExport: false, matterFile: true });
});

test("a delivery asks for every scope of the tool that made it", async () => {
  const file = fileUnder(
    toolDeliveryRights(REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION),
  );
  const openedWith = async (grantedScopes: string[]) =>
    await mayOpenDelivery(
      tx(OWNER),
      file,
      mcpDeliveryOpener({ memberRole: "owner", grantedScopes }),
    );

  expect(await openedWith(["stella:read"])).toBe(false);
  expect(await openedWith(["stella:templates"])).toBe(false);
  expect(await openedWith(["stella:read", "stella:templates"])).toBe(true);
});
