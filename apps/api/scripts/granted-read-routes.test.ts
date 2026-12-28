import { expect, test } from "bun:test";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { apiRoutes } from "@/api/api-routes";

import { grantedReads, printGrantedReadRoutes } from "./granted-read-routes";

const route = (method: string, path: string, permissions?: unknown) => ({
  method,
  path,
  definition: { config: permissions === undefined ? {} : { permissions } },
});

test("lists the money reads a plain member is refused, with their rights", () => {
  expect(
    grantedReads([
      route("GET", "/v1/rates/:workspaceId", BILLING_MATTER_READ_PERMISSION),
      route("GET", "/v1/matters", { workspace: ["read"] }),
      route("GET", "/v1/legal-holds", { legalHold: ["place"] }),
      route("POST", "/v1/rates/:workspaceId", BILLING_MATTER_READ_PERMISSION),
      route("GET", "/v1/health"),
    ]),
  ).toEqual([
    {
      path: "/v1/rates/:workspaceId",
      permissions: BILLING_MATTER_READ_PERMISSION,
    },
  ]);
});

test("refuses a right the role grants do not know", () => {
  expect(() =>
    grantedReads([route("GET", "/v1/x", { money: ["see"] })]),
  ).toThrow(
    '/v1/x asks for rights the role grants do not know: {"money":["see"]}',
  );
  expect(() =>
    grantedReads([route("GET", "/v1/x", { billing: ["see"] })]),
  ).toThrow(
    '/v1/x asks for rights the role grants do not know: {"billing":["see"]}',
  );
});

test("prints a read beside the reads below it", () => {
  const printed = printGrantedReadRoutes([
    { path: "/v1/invoices/:id", permissions: { billing: ["read"] } },
    { path: "/v1/invoices/:id/prefill", permissions: { billing: ["read"] } },
  ]);
  expect(printed).toContain(
    `{ "v1": { "invoices": { ":id": { get: { grant: PermissionGrant<{ billing: ["read"] }> }; "prefill": { get: { grant: PermissionGrant<{ billing: ["read"] }> } } } } } }`,
  );
});

test("finds the reads of rates, expenses and invoices the API mounts", () => {
  const paths = grantedReads(apiRoutes).map((read) => read.path);
  for (const expected of [
    "/v1/rates/:workspaceId/resolve",
    "/v1/rate-cards",
    "/v1/expenses/:workspaceId",
    "/v1/invoices/:workspaceId/:invoiceId",
  ]) {
    expect(paths).toContain(expected);
  }
});
