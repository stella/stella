import { ok } from "node:assert";

import type { DesignOptions } from "@stll/api-contract/document-design";

import catalog from "@/api/handlers/organization-settings/document-designs/get";
import type remove from "@/api/handlers/organization-settings/document-designs/remove";
import type save from "@/api/handlers/organization-settings/document-designs/save";
import type upload from "@/api/handlers/organization-settings/document-designs/upload";
import { sessionMemberRole } from "@/api/lib/permission-authorization";

import type { EntityWorkflow } from "./entity-workflow";
import { createTestHandlerContext } from "./handler-context";
import { donor, initialHeader } from "./letterhead-workflow";

const path = "/v1/organization-settings/document-designs";
const uploadPath = "/v1/organization-settings/document-designs/letterheads";
export const emptyCatalog = { designs: [], letterheads: [], configured: false };
export const forbiddenDesignWrite = {
  code: 403,
  response: { code: "forbidden", message: "Forbidden" },
};
export const designOptions = (id: string) =>
  ({
    styleSetId: null,
    stationery: { type: "named", id },
    body: "agreement",
    cover: true,
    contents: true,
    annex: true,
  }) satisfies DesignOptions;
export const designWorkflow = ({ context }: EntityWorkflow) => {
  const base = (
    method: "POST" | "DELETE" | "GET",
    role: "owner" | "member",
  ) => ({
    ...context(new Request(`https://example.test${path}`, { method }), path),
    memberRole: sessionMemberRole(role),
  });
  const read = async () => {
    const result = await catalog.handler(
      createTestHandlerContext<Parameters<typeof catalog.handler>[0]>(
        base("GET", "member"),
      ),
    );
    ok("designs" in result);
    return result;
  };
  const letterhead = async (role: "owner" | "member") =>
    createTestHandlerContext<Parameters<typeof upload.handler>[0]>({
      ...context(
        new Request(`https://example.test${uploadPath}`, { method: "POST" }),
        uploadPath,
      ),
      memberRole: sessionMemberRole(role),
      body: { name: "Correspondence", file: await donor(initialHeader) },
    });
  const preset = (role: "owner" | "member", id: string, name = "Agreement") =>
    createTestHandlerContext<Parameters<typeof save.handler>[0]>({
      ...base("POST", role),
      body: { name, options: designOptions(id), isDefault: true },
    });
  const deletion = (type: "letterhead" | "design", id: string) =>
    createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
      ...base("DELETE", "owner"),
      body: { type, id },
    });
  return { read, letterhead, preset, deletion };
};
