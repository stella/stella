import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";

/** The tenant ID Claude needs and the Claude organizations trusted. */
export const fetchOrgAutoConnectSettings = async (signal?: AbortSignal) =>
  unwrapApiResponse(
    await api["organization-settings"]["auto-connect"].get(
      signal ? { fetch: { signal } } : undefined,
    ),
  );

export const trustOrgAutoConnectIssuer = async (issuer: string) =>
  await invokeAppOnlyWrite(
    "organization-settings.auto-connect.issuers.post",
    async () =>
      unwrapApiResponse(
        await api["organization-settings"]["auto-connect"].issuers.post({
          issuer,
        }),
      ),
  );

export const removeOrgAutoConnectIssuer = async (issuerId: string) =>
  await invokeAppOnlyWrite(
    "organization-settings.auto-connect.issuers.delete",
    async () =>
      unwrapApiResponse(
        await api["organization-settings"]["auto-connect"]
          .issuers({ issuerId })
          .delete(),
      ),
  );
