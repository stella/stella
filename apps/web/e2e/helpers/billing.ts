import type { APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { apiGet, apiPost, apiPut } from "./api";
import type { ApiOk } from "./route-mock";

export const BILLING_CURRENCY = "CZK";
/** 3,600.00 an hour, in minor units. */
export const HOURLY_RATE = 360_000;

type BilledMatterOptions = {
  label: string;
  clientId?: string;
  memberUserIds?: string[];
};

/** A matter whose time is billed at `HOURLY_RATE`. */
export const createBilledMatter = async (
  request: APIRequestContext,
  { label, clientId, memberUserIds }: BilledMatterOptions,
) => {
  const name = `${label}-${randomUUID().slice(0, 8)}`;
  const { id } = await apiPut<{ id: string }>(request, "/workspaces", {
    name,
    ...(clientId === undefined ? {} : { clientId }),
    ...(memberUserIds === undefined ? {} : { memberUserIds }),
  });
  const table = await apiPut<ApiOk<"v1/rates/:workspaceId", "put">>(
    request,
    `/rates/${id}`,
    { name: "Standard rates", currency: BILLING_CURRENCY, isDefault: true },
  );
  await apiPut(request, `/rates/${id}/${table.id}/entries`, {
    currency: BILLING_CURRENCY,
    hourlyRate: HOURLY_RATE,
    effectiveFrom: "2024-01-01",
  });
  return { id, name };
};

/** A matter with time or invoices is kept for its records, so it is archived. */
export const archiveMatter = async (
  request: APIRequestContext,
  workspaceId: string,
) => {
  await apiPost(request, `/workspaces/${workspaceId}/archive`, {});
};

/** What issuing a Czech invoice needs, set up once for the organization. */
export const ensureIssuingSetup = async (request: APIRequestContext) => {
  const sellers = await apiGet<ApiOk<"v1/seller-profiles", "get">>(
    request,
    "/seller-profiles",
  );
  if (!sellers.items.some(({ isDefault }) => isDefault)) {
    await apiPost(request, "/seller-profiles", {
      legalName: "Hartvich a partneři, advokátní kancelář, s.r.o.",
      registrationId: "14710498",
      vatId: "CZ14710498",
      vatPayer: true,
      registerEntry: "C 371204 vedená u Městského soudu v Praze",
      addressLine1: "Vodičkova 700/30",
      city: "Praha",
      postalCode: "110 00",
      country: "CZ",
      defaultCurrency: BILLING_CURRENCY,
    });
  }
  await apiPost(request, "/vat-rates/apply-preset", { country: "CZ" });
  const series = await apiGet<ApiOk<"v1/number-series", "get">>(
    request,
    "/number-series",
  );
  const numbered = series.items.some(
    ({ documentType, isDefault }) => documentType === "invoice" && isDefault,
  );
  if (!numbered) {
    await apiPost(request, "/number-series", {
      documentType: "invoice",
      name: "Invoices",
      pattern: "{YYYY}-{SEQ}",
      padding: 4,
    });
  }
};

/** A Czech company, so its invoices carry the domestic VAT rate. */
export const createBilledClient = async (request: APIRequestContext) => {
  const displayName = "Zelená louka a.s.";
  const { id } = await apiPut<{ id: string }>(request, "/contacts", {
    type: "organization",
    displayName,
    organizationName: displayName,
    billingAddress: {
      line1: "Masarykova 12",
      city: "Brno",
      postalCode: "602 00",
      country: "CZ",
    },
  });
  return { id, displayName };
};
