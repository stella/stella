import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { API_OAUTH_RESOURCE_SCOPES } from "@stll/api-contract/api-oauth-resource";

import { ACCOUNT_ACCESS } from "@/api/lib/api-handlers";
import {
  admitApiAccessTokenRoute,
  API_OAUTH_ROUTES,
} from "@/api/lib/auth/api-access-token";
import { isRecord } from "@/api/lib/type-guards";
import { apiApp } from "@/api/server";
import { repositoryCapabilityCatalog } from "@/api/tests/helpers/repository-capability-catalog";

import { deriveCapabilityId } from "../../../scripts/lib/capability-catalog";

const REPO_ROOT = new URL("../../../../../", import.meta.url);

const catalog = new Map(
  repositoryCapabilityCatalog.flatMap((entry) =>
    isRecord(entry) && typeof entry["id"] === "string"
      ? [[entry["id"], entry] as const]
      : [],
  ),
);

const handlerConfigOf = (module: unknown, exportName: string) => {
  const endpoint = isRecord(module) ? module[exportName] : undefined;
  const config = isRecord(endpoint) ? endpoint["config"] : undefined;
  return {
    endpoint,
    accountAccess: isRecord(config) ? config["accountAccess"] : undefined,
    access: isRecord(config) ? config["access"] : undefined,
    mcp: isRecord(config) ? config["mcp"] : undefined,
    /** A plumbing endpoint's caller kind (`lib/endpoints.ts`). */
    routeAccess: isRecord(endpoint) ? endpoint["access"] : undefined,
  };
};

const ROUTES: readonly (readonly [
  string,
  {
    readonly handler: string;
    readonly scope: string;
    readonly exportName?: string;
    readonly uncataloged?: string;
  },
])[] = Object.entries(API_OAUTH_ROUTES);

describe("the routes an API access token opens", () => {
  // Agreeing starts work on a person's computer with their subscription, so
  // only they answer, in stella's own apps. An agent's run token opens no
  // route of this API at all (`apiAccessTokenClaimsSchema`).
  test("no connected app or agent answers for a member whose computer writes law suggestions", () => {
    const answers = apiApp.routes.filter(({ path }) =>
      path.includes("/organization-settings/my-law-suggestions"),
    );
    expect(
      answers.map(({ method, path }) => `${method} ${path}`).toSorted(),
    ).toEqual([
      "GET /v1/organization-settings/my-law-suggestions",
      "POST /v1/organization-settings/my-law-suggestions",
      "POST /v1/organization-settings/my-law-suggestions/stop",
    ]);
    for (const { method, path } of answers) {
      expect(
        admitApiAccessTokenRoute({
          method,
          route: path,
          scopes: API_OAUTH_RESOURCE_SCOPES,
        }),
      ).toMatchObject({ admitted: false });
    }
  });

  test.each(ROUTES)(
    "%s is the live route of its handler, at the scope its capability carries",
    async (key, { handler, scope, exportName, uncataloged }) => {
      const [method, path] = key.split(" ");
      const route = apiApp.routes.find(
        (candidate) => candidate.method === method && candidate.path === path,
      );
      expect(route).toBeDefined();

      const endpoint = handlerConfigOf(
        await import(fileURLToPath(new URL(handler, REPO_ROOT))),
        exportName ?? "default",
      );
      const definition: unknown = route?.definition;
      expect(definition).toBe(endpoint.endpoint);
      expect(endpoint.accountAccess).not.toBe(ACCOUNT_ACCESS.accountControl);

      const capability = catalog.get(
        deriveCapabilityId({ file: handler, exportName }),
      );
      if (uncataloged === "plumbing") {
        // A plumbing endpoint has no capability and no handler config to be
        // internal by. Only a member endpoint qualifies, so the token meets
        // the same member access a browser session does.
        expect(capability).toBeUndefined();
        expect(endpoint.mcp).toBeUndefined();
        expect(endpoint.routeAccess).toBe("member");
        return;
      }
      if (uncataloged !== undefined) {
        // An uncataloged handler has no capability to carry a scope; it
        // must be internal for exactly the reason its entry gives.
        expect(capability).toBeUndefined();
        expect(endpoint.mcp).toEqual({ type: "internal", reason: uncataloged });
        return;
      }
      expect({
        access: capability?.["access"],
        scope: capability?.["scope"],
      }).toEqual({
        // A POST that only reads (a query with a body) declares it.
        access: endpoint.access ?? (method === "GET" ? "read" : "write"),
        scope,
      });
    },
  );
});
