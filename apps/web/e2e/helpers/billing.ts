import type { APIRequestContext, Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { Temporal } from "@stll/time";

import { DOUBLE_PRESS_MS } from "../../src/components/billing/single-click";
import { apiPost, apiPut } from "./api";
import type { ApiOk } from "./route-mock";
import { expect } from "./test";

export const BILLING_CURRENCY = "CZK";
/** 3,600.00 an hour, in minor units. */
export const HOURLY_RATE = 360_000;

/**
 * The zone the browsers under test run in. `setUpBilling` gives it to the
 * organization, so the day a form proposes is the day the server accepts.
 */
export const BILLING_TIME_ZONE = Temporal.Now.timeZoneId();

/**
 * What an amount field holds, in minor units. A field may drop the separators
 * that were typed, so the amount is compared and not its spelling.
 */
export const expectAmount = async (
  field: Locator,
  minorUnits: number,
  options?: { timeout: number },
) => {
  await expect
    .poll(
      async () =>
        Math.round(
          Number((await field.inputValue()).replaceAll(",", "")) * 100,
        ),
      options,
    )
    .toBe(minorUnits);
};

/**
 * Presses a button that stands where the last one was pressed. The composer
 * takes two presses at one point in quick succession as one double click, so
 * this one comes after that time, as a person's next decision does.
 */
export const pressNext = async (
  button: Locator,
  options?: { timeout: number },
) => {
  await button.page().waitForTimeout(DOUBLE_PRESS_MS + 50);
  await button.click(options);
};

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

type SellerOptions = { registerEntry?: string };

const postSeller = async (
  request: APIRequestContext,
  { registerEntry }: SellerOptions,
) => {
  const legalName = "Hartvich a partneři, advokátní kancelář, s.r.o.";
  await apiPost(request, "/seller-profiles", {
    legalName,
    ...(registerEntry === undefined ? {} : { registerEntry }),
    registrationId: "14710498",
    vatId: "CZ14710498",
    vatPayer: true,
    addressLine1: "Vodičkova 700/30",
    city: "Praha",
    postalCode: "110 00",
    country: "CZ",
    defaultCurrency: BILLING_CURRENCY,
  });
  return { legalName };
};

/** A Czech seller without its register entry, which issuing requires. */
export const createIncompleteSeller = async (request: APIRequestContext) =>
  await postSeller(request, {});

/** A Czech VAT payer whose invoices can be issued. */
export const createSeller = async (request: APIRequestContext) =>
  await postSeller(request, {
    registerEntry: "C 371204 vedená u Městského soudu v Praze",
  });

/** Turns billing on; until then its routes answer 404. Repeating it is safe. */
export const enrolInBilling = async (request: APIRequestContext) => {
  await apiPut(
    request,
    "/organization-settings/feature-enrolments/time-billing",
    {},
  );
};

/** Turns billing on in an organization that has none of its settings yet. */
export const setUpBilling = async (request: APIRequestContext) => {
  await enrolInBilling(request);
  await apiPost(request, "/organization-settings", {
    timeZone: BILLING_TIME_ZONE,
  });
  await apiPost(request, "/vat-rates/apply-preset", { country: "CZ" });
  await apiPost(request, "/number-series", {
    documentType: "invoice",
    name: "Invoices",
    pattern: "{YYYY}-{SEQ}",
    padding: 4,
  });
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

type ApprovedTimeOptions = { narrative: string; durationMinutes: number };

/** Time worked on the 10th of last month, already approved for billing. */
export const createApprovedTime = async (
  request: APIRequestContext,
  matterId: string,
  { narrative, durationMinutes }: ApprovedTimeOptions,
) => {
  const dateWorked = Temporal.Now.plainDateISO(BILLING_TIME_ZONE)
    .subtract({ months: 1 })
    .with({ day: 10 })
    .toString();
  const { id } = await apiPut<ApiOk<"v1/time-entries/:workspaceId", "put">>(
    request,
    `/time-entries/${matterId}`,
    { dateWorked, timezoneId: BILLING_TIME_ZONE, durationMinutes, narrative },
  );
  await apiPost(request, "/time-entries/approve", { ids: [id] });
  return { id, dateWorked };
};

/** An invoice for the entries, issued on the 15th of last month. */
export const createIssuedInvoice = async (
  request: APIRequestContext,
  matterId: string,
  timeEntryIds: string[],
) => {
  const invoiceDate = Temporal.Now.plainDateISO(BILLING_TIME_ZONE)
    .subtract({ months: 1 })
    .with({ day: 15 })
    .toString();
  const { id } = await apiPut<ApiOk<"v1/invoices/:workspaceId", "put">>(
    request,
    `/invoices/${matterId}`,
    { invoiceDate, currency: BILLING_CURRENCY, timeEntryIds },
  );
  await apiPost(request, `/invoices/${matterId}/${id}/transition`, {
    action: "finalize",
  });
  return { id, invoiceDate };
};

/** An issued invoice that is marked as sent. */
export const createSentInvoice = async (
  request: APIRequestContext,
  matterId: string,
  timeEntryIds: string[],
) => {
  const invoice = await createIssuedInvoice(request, matterId, timeEntryIds);
  await apiPost(request, `/invoices/${matterId}/${invoice.id}/transition`, {
    action: "send",
  });
  return invoice;
};
