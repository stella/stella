import { and, eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import { auditLogs, organizationSettings } from "@/api/db/schema";
import getContent from "@/api/handlers/organization-settings/letterhead/content/get";
import getStatus from "@/api/handlers/organization-settings/letterhead/get";
import type update from "@/api/handlers/organization-settings/letterhead/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { EntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { letterheadTemplate } from "@/api/tests/helpers/template-stories";

const route = "/v1/organization-settings/letterhead";
export const initialHeader = "Linden Quay Legal";
export const nextHeader = "Willow Bridge Counsel";
export const donor = async (text: string) =>
  new File(
    [new Uint8Array(await letterheadTemplate(text))],
    "letterhead.docx",
    { type: DOCX_MIME_TYPE },
  );

// Reopen the stored package independently of the authoring engine. Check every
// XML part, including any parts no longer referenced by the document.
export const readHeaders = async (bytes: Uint8Array) => {
  const zip = await ZipArchive.read(bytes);
  const headers = new Set<string>();
  for (const entry of zip.entries()) {
    if (!entry.path.endsWith(".xml")) {
      continue;
    }
    const xml = await entry.text();
    ok(!xml.includes(">Agreement<") && !xml.includes("Cedar Dock Partners"));
    for (const label of [initialHeader, nextHeader]) {
      if (xml.includes(label)) {
        ok(xml.includes("<w:hdr"));
        headers.add(label);
      }
    }
  }
  return [...headers];
};

export const letterheadWorkflow = ({
  context,
  organizationId,
  scopedDb,
}: EntityWorkflow) => {
  const settings = (method: "GET" | "POST" | "DELETE") =>
    context(new Request(`https://example.test${route}`, { method }), route);
  const status = async () => {
    const result = await getStatus.handler(
      createTestHandlerContext<Parameters<typeof getStatus.handler>[0]>({
        ...settings("GET"),
        memberRole: sessionMemberRole("member"),
      }),
    );
    ok("configured" in result);
    return result;
  };
  const upload = (file: File, revision: string) =>
    createTestHandlerContext<Parameters<typeof update.handler>[0]>({
      ...settings("POST"),
      body: { file, revision },
    });
  const content = async (revision: string) =>
    await getContent.handler(
      createTestHandlerContext<Parameters<typeof getContent.handler>[0]>({
        ...context(
          new Request(
            `https://example.test${route}/content?revision=${revision}`,
          ),
          "/v1/organization-settings/letterhead/content",
        ),
        memberRole: sessionMemberRole("member"),
        query: { revision },
      }),
    );
  const read = async () => {
    const { stored, writes } = await scopedDb(async (tx) => {
      const [row] = await tx
        .select({ docx: organizationSettings.letterheadDocx })
        .from(organizationSettings)
        .where(eq(organizationSettings.organizationId, organizationId));
      const events = await tx
        .select({ id: auditLogs.id })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.resourceId, organizationId),
            eq(
              auditLogs.resourceType,
              AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            ),
            eq(auditLogs.action, AUDIT_ACTION.UPDATE),
          ),
        );
      return { stored: row?.docx, writes: events.length };
    });
    return { headers: stored ? await readHeaders(stored) : [], writes };
  };
  const initial = async () => {
    const current = await status();
    deepStrictEqual(current, { configured: false, revision: "none" });
    return current.revision;
  };
  return { settings, status, upload, initial, content, read };
};
