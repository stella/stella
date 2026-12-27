import type { APIRequestContext } from "@playwright/test";
import { expect } from "@playwright/test";
import * as v from "valibot";

import { observeRead } from "../core/evidence";
import { API_REQUEST_TIMEOUT_MS, apiGet, E2E_API_ORIGIN } from "./api";

const AUDIT_EXPORT_PATH = "/organizations/audit-export";
const AUDIT_EXPORT_READY_TIMEOUT_MS = 120_000;

type AuditExportLatest = {
  latest: { id: string; status: string; coversCurrentTrail?: boolean } | null;
};

const organizationList = v.array(
  v.object({ id: v.string(), name: v.string(), slug: v.string() }),
);

/** The organizations of the person signed in on `api`. */
export const readOrganizations = async (api: APIRequestContext) =>
  await observeRead("GET", async () => {
    const response = await api.get(
      `${E2E_API_ORIGIN}/api/auth/organization/list`,
      { timeout: API_REQUEST_TIMEOUT_MS },
    );
    expect(response.ok(), await response.text()).toBe(true);
    return {
      response,
      value: v.parse(organizationList, await response.json()),
    };
  });

const requestAuditExport = async (request: APIRequestContext) => {
  const requested = await request.post(
    `${E2E_API_ORIGIN}/v1${AUDIT_EXPORT_PATH}`,
  );
  expect(requested.ok(), await requested.text()).toBe(true);
};

/**
 * Delete the request context's active organization the way an owner does:
 * export its audit log, wait for the archive, download it, then delete.
 */
export const deleteTestOrganization = async (
  request: APIRequestContext,
  organizationId: string,
): Promise<void> => {
  await requestAuditExport(request);
  await expect
    .poll(
      async () => {
        const { latest } = await apiGet<AuditExportLatest>(
          request,
          AUDIT_EXPORT_PATH,
        );
        // Scheduled work, such as the check of a new client against the
        // sanctions lists, may write to the log after the archive was made.
        // It then stays outdated until the owner asks for a new one.
        if (latest?.status === "ready" && latest.coversCurrentTrail === false) {
          await requestAuditExport(request);
        }
        return latest;
      },
      { timeout: AUDIT_EXPORT_READY_TIMEOUT_MS },
    )
    .toMatchObject({ status: "ready", coversCurrentTrail: true });
  const { latest } = await apiGet<AuditExportLatest>(
    request,
    AUDIT_EXPORT_PATH,
  );
  const archive = await request.get(
    `${E2E_API_ORIGIN}/v1/me/data-exports/${encodeURIComponent(latest?.id ?? "")}/download`,
  );
  expect(archive.ok(), await archive.text()).toBe(true);
  const deleted = await request.post(
    `${E2E_API_ORIGIN}/api/auth/organization/delete`,
    { data: { organizationId } },
  );
  expect(deleted.ok(), await deleted.text()).toBe(true);
};
