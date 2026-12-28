import { QueryClient } from "@tanstack/react-query";
import { describe, expect, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { createTestState } from "@stll/test-state";

const testState = createTestState({ file: import.meta.path, config: {} });

testState.setEnvIfAbsent("VITE_API_URL", "http://localhost:3001");

const { documentReferenceKeys, resolveFileDocumentReference } =
  await import("@/lib/files/document-reference-queries");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { installSessionCacheGuard } = await import("@/lib/session-cache-guard");
const { resourceMutation } = await import("@/lib/workspace-realtime");

const VERIFICATION_CODE = "kx8mq2n4p3";

/** A document as downloaded from stella: its code sits in the properties. */
const stampedFile = async () => {
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types/>',
  );
  zip.set(
    "word/document.xml",
    '<?xml version="1.0" encoding="UTF-8"?><w:document><w:body/></w:document>',
  );
  zip.set(
    "docProps/custom.xml",
    [
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"',
      ' xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">',
      '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="stella-ref">',
      "<vt:lpwstr>2026/001/015.v3</vt:lpwstr></property>",
      '<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="3" name="stella-code">',
      `<vt:lpwstr>${VERIFICATION_CODE}</vt:lpwstr></property></Properties>`,
    ].join(""),
  );
  const bytes = (await zip.generate({ compression: "store" })).buffer;
  return new File([bytes], "lease.docx", { type: DOCX_MIME_TYPE });
};

describe("document reference query cache", () => {
  test("isolates the same verification code by active organization", () => {
    const verificationCode = "kx8mq2n4p3";
    const organizationA = documentReferenceKeys.byCode({
      organizationId: "org_1",
      verificationCode,
    });
    const organizationB = documentReferenceKeys.byCode({
      organizationId: "org_2",
      verificationCode,
    });

    expect(organizationA).toEqual([
      "document-reference",
      "org_1",
      verificationCode,
    ]);
    expect(organizationB).not.toEqual(organizationA);
  });
});

test("a file uploaded after its document was renamed is offered under the new name", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const uninstall = installSessionCacheGuard(client, {
    isAuthFlowPage: () => false,
    reloadDocument: () => undefined,
    reloadDocumentAt: () => undefined,
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  let entityName = "Lease draft";
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        Response.json({
          entityId: "entity-lease",
          entityName,
          workspaceId: "workspace-lease",
          workspaceName: "Lease",
          stamp: "2026/001/015.v3",
          versionNumber: 3,
          currentStamp: "2026/001/015.v3",
          currentVersionNumber: 3,
        }),
      { preconnect: () => undefined },
    ),
  );
  const file = await stampedFile();
  const offeredName = async () =>
    (
      await resolveFileDocumentReference({
        queryClient: client,
        file,
        organizationId: MEMBER_SESSION.session.activeOrganizationId,
      })
    )?.match.entityName;
  try {
    expect(await offeredName()).toBe("Lease draft");
    await resourceMutation({
      mutation: "renameEntity",
      queryClient: client,
      mutationFn: async (_variables: {
        workspaceId: string;
        entityId: string;
      }) => {
        entityName = "Lease, signed";
        await Promise.resolve();
      },
    })({ workspaceId: "workspace-lease", entityId: "entity-lease" });
    expect(await offeredName()).toBe("Lease, signed");
  } finally {
    transport.mockRestore();
    uninstall();
    client.clear();
  }
});
