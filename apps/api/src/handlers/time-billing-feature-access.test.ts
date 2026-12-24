import type { CallToolResult } from "@modelcontextprotocol/server";
import { panic, Result } from "better-result";
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { createTestState } from "@stll/test-state";

import { apiRoutes } from "@/api/api-routes";
import { env } from "@/api/env";
import { firmBillingCodesRoute } from "@/api/handlers/billing-codes/firm/routes";
import { billingCodesRoute } from "@/api/handlers/billing-codes/routes";
import { clientInvoicesRoute } from "@/api/handlers/client-invoices/routes";
import {
  createDesktopBillingDraftSettingsReadEndpoint,
  createDesktopBillingDraftSettingsUpdateEndpoint,
  readBillingDraftSettings,
  updateBillingDraftSettings,
} from "@/api/handlers/desktop-time-entries/billing-draft-settings";
import billingDrafts, {
  createDesktopBillingDraftEndpoint,
} from "@/api/handlers/desktop-time-entries/billing-drafts";
import { desktopTimeEntriesRoute } from "@/api/handlers/desktop-time-entries/routes";
import { expensesRoute } from "@/api/handlers/expenses/routes";
import { invoiceReportsRoute } from "@/api/handlers/invoice-reports/routes";
import {
  invoiceSendManagementRoute,
  invoiceSendsRoute,
  invoicesRoute,
} from "@/api/handlers/invoices/routes";
import { listsRoute } from "@/api/handlers/lists/routes";
import { numberSeriesRoute } from "@/api/handlers/number-series/routes";
import { organizationSettingsRoute } from "@/api/handlers/organization-settings/routes";
import { rateCardsRoute } from "@/api/handlers/rates/cards/routes";
import { ratesRoute } from "@/api/handlers/rates/routes";
import { savedTimeNarrativesRoute } from "@/api/handlers/saved-time-narratives/routes";
import { sellerProfilesRoute } from "@/api/handlers/seller-profiles/routes";
import { timeApprovalQueueRoute } from "@/api/handlers/time-entries/approval-queue/routes";
import { internalTimeEntriesRoute } from "@/api/handlers/time-entries/internal/routes";
import { myTimeEntriesRoute } from "@/api/handlers/time-entries/me/routes";
import { memberTimeTargetsRoute } from "@/api/handlers/time-entries/members/routes";
import { timeEntryReportRoute } from "@/api/handlers/time-entries/report/routes";
import { timeEntriesRoute } from "@/api/handlers/time-entries/routes";
import { timeTimersRoute } from "@/api/handlers/time-timers/routes";
import { vatRateRoute } from "@/api/handlers/vat-rates/routes";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import type { RouteEntry } from "@/api/http/route";
import { featureAccessSnapshotFromAuthorization } from "@/api/lib/auth";
import type { ValidateAuthValue } from "@/api/lib/auth";
import {
  featureAccessGate,
  featureAccessGateFeature,
} from "@/api/lib/auth/feature-access/route";
import { toSafeId } from "@/api/lib/branded-types";
import {
  deploymentFeatureGateExceptionFlag,
  deploymentFeatureGateFlag,
} from "@/api/lib/deployment-feature-route";
import { defineEndpoint } from "@/api/lib/endpoints";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { isRecord } from "@/api/lib/type-guards";
import {
  featureOmittedCapabilityIds,
  parseCatalog,
} from "@/api/mcp/capability-tools";
import { MCP_ALL_RESOURCE_SCOPES, MCP_MODES } from "@/api/mcp/constants";
import { mcpOmittedToolNamesByReason } from "@/api/mcp/server-core";
import { listStaticMcpToolDefinitions } from "@/api/mcp/static-tool-definitions";
import { FEATURE_DISABLED_MESSAGE } from "@/api/mcp/tool-utils";
import { getMcpToolDefinition, handleMcpToolCall } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";
import { createDesktopBillingDraftRequest } from "@/api/tests/helpers/desktop-billing-draft";
import {
  claimFixtureDeviceProof,
  createDesktopDeviceSigner,
} from "@/api/tests/helpers/desktop-device-proof";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { repositoryCapabilityCatalog } from "@/api/tests/helpers/repository-capability-catalog";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const testState = createTestState({ file: import.meta.path, config: env });
testState.beforeAll(() => {
  testState.setConfig("FEATURE_INVOICE_LINKS", true);
});

const capabilityCatalog = parseCatalog(repositoryCapabilityCatalog);

const FLAG = "FEATURE_TIME_BILLING";
const FEATURE_ID = "time-billing";
const ORGANIZATION_ID = "org_test";
const USER_ID = "user_test";
const PATH_ID = "00000000-0000-4000-8000-000000000001";

const snapshotFor = (enabled: boolean, deploymentEnabled = true) =>
  createFeatureAccessSnapshot({
    userId: USER_ID,
    organizationId: ORGANIZATION_ID,
    decisions: new Map([
      [
        FEATURE_ID,
        decideFeatureAccess({
          registry: FEATURE_REGISTRY,
          featureId: FEATURE_ID,
          userId: USER_ID,
          organizationId: ORGANIZATION_ID,
          membership: true,
          user: { email: "member@example.test", emailVerified: true },
          grants: {},
          enrolments: enabled
            ? [
                {
                  userId: USER_ID,
                  organizationId: ORGANIZATION_ID,
                  featureId: FEATURE_ID,
                },
              ]
            : [],
          deploymentEnabled,
        }),
      ],
    ]),
  });
const enrolledContext = () =>
  asTestRaw<AuthorizedMcpRequestContext>({
    userId: USER_ID,
    organizationId: ORGANIZATION_ID,
    featureAccessSnapshot: snapshotFor(true),
    accessibleWorkspaceIds: [PATH_ID],
    grantedScopes: MCP_ALL_RESOURCE_SCOPES,
    // An owner sees every billing tool, so enrolment is the only variable.
    memberRole: "owner",
  });

// Invoice link sending and its management are measured by their own tests.
const INVOICE_SEND_ROUTES = [
  ...invoiceSendsRoute,
  ...invoiceSendManagementRoute,
];
const isInvoiceSendRoute = (entry: RouteEntry) =>
  INVOICE_SEND_ROUTES.some(({ definition }) => definition === entry.definition);

const TIME_BILLING_ROUTES: Readonly<Record<string, readonly RouteEntry[]>> = {
  billingCodesRoute,
  expensesRoute,
  firmBillingCodesRoute,
  internalTimeEntriesRoute,
  invoicesRoute: invoicesRoute.filter((entry) => !isInvoiceSendRoute(entry)),
  clientInvoicesRoute,
  memberTimeTargetsRoute,
  myTimeEntriesRoute,
  invoiceReportsRoute,
  timeEntryReportRoute,
  numberSeriesRoute,
  organizationBillingDraftsRoute: organizationSettingsRoute.filter(({ path }) =>
    path.startsWith("/organization-settings/billing-drafts"),
  ),
  memberBillingAccessRoute: organizationSettingsRoute.filter(({ path }) =>
    /^\/organization-settings\/members\/[^/]+\/billing$/u.test(path),
  ),
  rateCardsRoute,
  ratesRoute,
  savedTimeNarrativesRoute,
  sellerProfilesRoute,
  timeApprovalQueueRoute,
  timeEntriesRoute,
  timeTimersRoute,
  vatRateRoute,
};

const NATIVE_TIME_BILLING_ROUTES = [
  {
    method: "GET",
    path: "/v1/desktop/billing-drafts/settings",
    definition: readBillingDraftSettings,
    body: undefined,
  },
  {
    method: "POST",
    path: "/v1/desktop/billing-drafts",
    definition: billingDrafts,
    body: createDesktopBillingDraftRequest({ matterId: PATH_ID }),
  },
] as const;

/** Mounted without the deployment flag, so a consent withdrawal always
 * reaches the server; every other change still needs the feature. */
const CONSENT_SETTINGS_ROUTE = {
  method: "PUT",
  path: "/v1/desktop/billing-drafts/settings",
  definition: updateBillingDraftSettings,
} as const;
const FEATURE_SETTINGS_CHANGES = [
  { type: "grant_consent", revision: null },
  { type: "set_preference", revision: null, preference: "Shorter" },
] as const;

/**
 * Runs `run` as a deployed (strict) process with the flag set, restoring both
 * afterwards. Local development serves the feature whatever the flag says, so
 * strict mode is what makes the flag decide.
 */
const withTimeBilling = async <T>(
  enabled: boolean,
  run: () => Promise<T>,
): Promise<T> => {
  const previous = env[FLAG];
  testState.setConfig(FLAG, enabled);
  const restoreRuntimeMode = setRuntimeModeForTesting({
    mode: RUNTIME_MODE.strict,
  });
  try {
    return await run();
  } finally {
    testState.setConfig(FLAG, previous);
    restoreRuntimeMode();
  }
};

/** A route group served on its own, with the production error answers. */
const serveRoutes = (entries: readonly RouteEntry[]) =>
  serveForTest(createHttpApp({ routes: entries, middleware: [errorBoundary] }));

/**
 * The flag decides only in a deployed process, and the deployment gate is the
 * group's outermost stage, ahead of the feature-access gate: a disabled flag
 * hides the routes before any member lookup.
 */
/**
 * Whether a mounted route is hidden by the deployment flag first, then by the
 * feature's enrolment: read from the gates the route actually runs.
 */
const hasTimeBillingGates = ({ middleware }: RouteEntry): boolean => {
  const deployment = middleware.findIndex(
    (stage) => deploymentFeatureGateFlag(stage) === FLAG,
  );
  const enrolment = middleware.findIndex(
    (stage) => featureAccessGateFeature(stage) === FEATURE_ID,
  );
  return deployment !== -1 && enrolment > deployment;
};

const requestsFor = (route: readonly RouteEntry[]): Request[] =>
  route.map(
    ({ method, path }) =>
      new Request(
        `http://localhost${path.replaceAll(/:[A-Za-z]+/gu, () => PATH_ID)}`,
        { method },
      ),
  );

const describeResponse = async (response: Response) => ({
  status: response.status,
  body: await response.text(),
});

/** What another flagged route group answers while its own flag is off. */
const disabledFlagResponse = async () => {
  const previous = env.FEATURE_LEGAL_LISTS;
  testState.setConfig("FEATURE_LEGAL_LISTS", false);
  const restoreRuntimeMode = setRuntimeModeForTesting({
    mode: RUNTIME_MODE.strict,
  });
  try {
    await using server = serveRoutes(listsRoute);
    return await describeResponse(
      await server.fetch(new Request(`http://localhost/lists/${PATH_ID}`)),
    );
  } finally {
    testState.setConfig("FEATURE_LEGAL_LISTS", previous);
    restoreRuntimeMode();
  }
};

const errorOf = (result: CallToolResult) => {
  const item = result.content.at(0);
  const parsed = v.safeParse(
    v.object({ error: v.object({ code: v.string(), message: v.string() }) }),
    item?.type === "text" ? JSON.parse(item.text) : null,
  );
  return parsed.success
    ? { code: parsed.output.error.code, message: parsed.output.error.message }
    : { code: "none", message: "none" };
};

const timeBillingToolNames = (mode: (typeof MCP_MODES)[number]) =>
  listStaticMcpToolDefinitions(mode)
    .filter((definition) => definition.feature === FLAG)
    .map((definition) => definition.name)
    .toSorted();

describe("time billing admission census", () => {
  test("every gated route is exercised and owned handlers require their feature decision", async () => {
    // Caller-enrolled routes are measured separately from invoice management.
    const census = Object.values(TIME_BILLING_ROUTES).flat();
    const flagged = apiRoutes.filter(
      (entry) =>
        entry.middleware.some(
          (stage) => deploymentFeatureGateFlag(stage) === FLAG,
        ) && !isInvoiceSendRoute(entry),
    );
    expect(flagged.length).toBeGreaterThan(0);
    // A group's paths lack the mount prefix; its definitions are the same
    // objects the served table carries.
    const censusDefinitions = new Set(
      [...census, ...NATIVE_TIME_BILLING_ROUTES].map(
        ({ definition }) => definition,
      ),
    );
    expect(
      flagged.filter(({ definition }) => !censusDefinitions.has(definition)),
    ).toEqual([]);
    expect(flagged).toHaveLength(
      census.length + NATIVE_TIME_BILLING_ROUTES.length,
    );
    for (const entry of NATIVE_TIME_BILLING_ROUTES) {
      expect(
        desktopTimeEntriesRoute.filter(
          ({ method, path, definition }) =>
            method === entry.method &&
            path === entry.path &&
            definition === entry.definition,
        ),
      ).toHaveLength(1);
    }
    const consentRoutes = desktopTimeEntriesRoute.filter(
      ({ method, path, definition }) =>
        method === CONSENT_SETTINGS_ROUTE.method &&
        path === CONSENT_SETTINGS_ROUTE.path &&
        definition === CONSENT_SETTINGS_ROUTE.definition,
    );
    expect(consentRoutes).toHaveLength(1);
    expect(
      consentRoutes.flatMap(({ middleware }) =>
        middleware.flatMap((stage) => deploymentFeatureGateFlag(stage) ?? []),
      ),
    ).toEqual([]);
    expect(
      consentRoutes.flatMap(({ middleware }) =>
        middleware.flatMap(
          (stage) => deploymentFeatureGateExceptionFlag(stage) ?? [],
        ),
      ),
    ).toEqual([FLAG]);
    for (const entry of organizationSettingsRoute.filter(({ path }) =>
      path.startsWith("/organization-settings/billing-drafts"),
    )) {
      expect(entry.definition.config["featureAccess"]).toEqual({
        featureId: FEATURE_ID,
        type: "required",
      });
    }
    expect(census.filter((entry) => !hasTimeBillingGates(entry))).toEqual([]);

    for (const directory of FEATURE_REGISTRY[FEATURE_ID].ownership
      .handlerDirectories) {
      const absolute = `${import.meta.dir}/../../../../${directory}`;
      for (const filename of new Glob("**/*.ts").scanSync(absolute)) {
        if (filename.endsWith(".test.ts")) {
          continue;
        }
        const source = await Bun.file(`${absolute}/${filename}`).text();
        if (!/createSafe(?:Root)?Handler\(/u.test(source)) {
          continue;
        }
        const module: { default?: unknown } = await import(
          `${absolute}/${filename}`
        );
        expect(
          isRecord(module.default) && isRecord(module.default["config"]),
        ).toBe(true);
        if (!isRecord(module.default) || !isRecord(module.default["config"])) {
          continue;
        }
        const invoiceLinks = invoiceSendsRoute.some(
          ({ definition }) => definition === module.default,
        );
        if (
          invoiceSendManagementRoute.some(
            ({ definition }) => definition === module.default,
          )
        ) {
          expect(module.default["config"]["featureAccess"]).toBeUndefined();
          expect(module.default["config"]["permissions"]).toEqual({
            invoice: ["update"],
          });
          continue;
        }
        if (invoiceLinks) {
          expect(module.default["config"]["featureAccess"]).toEqual({
            featureId: "invoice-links",
            type: "required",
          });
          expect(module.default["config"]["permissions"]).toEqual({
            invoice: ["update"],
          });
        } else {
          expect(module.default["config"]["featureAccess"]).toEqual({
            featureId: FEATURE_ID,
            type: "required",
          });
        }
      }
    }
    for (const mode of MCP_MODES) {
      for (const definition of listStaticMcpToolDefinitions(mode)) {
        if (definition.feature === FLAG) {
          expect(definition.featureId).toBe(FEATURE_ID);
        }
      }
    }
  });

  test("the exported invoice link group requires its organization invitation decision", () => {
    expect(invoiceSendsRoute.length).toBeGreaterThan(0);
    const served = apiRoutes.filter((entry) =>
      invoiceSendsRoute.some(
        ({ definition }) => definition === entry.definition,
      ),
    );
    expect(served).toHaveLength(invoiceSendsRoute.length);
    for (const entry of served) {
      expect(entry.definition.access).toBe("workspace");
      expect(entry.definition.config["permissions"]).toEqual({
        invoice: ["update"],
      });
      expect(entry.definition.config["featureAccess"]).toEqual({
        featureId: "invoice-links",
        type: "required",
      });
      expect(
        entry.middleware.some(
          (stage) => featureAccessGateFeature(stage) === "invoice-links",
        ),
      ).toBe(true);
      expect(
        entry.middleware.some(
          (stage) => deploymentFeatureGateFlag(stage) === FLAG,
        ),
      ).toBe(true);
    }
  });

  test("invoice history and revocation require normal invoice access and only billing availability", () => {
    const served = apiRoutes.filter((entry) =>
      invoiceSendManagementRoute.some(
        ({ definition }) => definition === entry.definition,
      ),
    );
    expect(served).toHaveLength(2);
    expect(served).toHaveLength(invoiceSendManagementRoute.length);
    for (const entry of served) {
      expect(entry.definition.access).toBe("workspace");
      expect(entry.definition.config["permissions"]).toEqual({
        invoice: ["update"],
      });
      expect(entry.definition.config["featureAccess"]).toBeUndefined();
      expect(
        entry.middleware.some(
          (stage) => deploymentFeatureGateFlag(stage) === FLAG,
        ),
      ).toBe(true);
      expect(
        entry.middleware.some(
          (stage) => featureAccessGateFeature(stage) !== undefined,
        ),
      ).toBe(false);
    }
  });

  test("invoice management is hidden when time billing is unavailable", async () => {
    await using server = serveRoutes(invoiceSendManagementRoute);
    const responses = await withTimeBilling(
      false,
      async () =>
        await Promise.all(
          requestsFor(invoiceSendManagementRoute).map(
            async (request) => await server.fetch(request),
          ),
        ),
    );
    expect(responses).toHaveLength(invoiceSendManagementRoute.length);
    for (const response of responses) {
      expect(response.status).toBe(404);
    }
  });

  test("unavailable decisions hide malformed requests before validation and enrolled callers reach the handler", async () => {
    for (const deploymentEnabled of [false, true]) {
      for (const enrolled of [false, true]) {
        const snapshot = snapshotFor(enrolled, deploymentEnabled);
        let executions = 0;
        const route = routes(
          {
            "/": {
              POST: defineEndpoint.public(
                { effect: "write", body: v.object({ required: v.string() }) },
                () => {
                  executions += 1;
                  return "served";
                },
              ),
            },
          },
          {
            middleware: [
              featureAccessGate(FEATURE_ID, {
                resolveAuth: async () => ({
                  ok: true,
                  value: createTestHandlerContext<ValidateAuthValue>({
                    audit: NO_AUDIT,
                    scopedDb: NO_DB,
                    featureAccessSnapshot: snapshot,
                    // The member lookup already decided feature access: the
                    // gate itself must not open a transaction or query.
                    safeDb: async () => {
                      throw new Error("the feature-access gate queried");
                    },
                  }),
                }),
              }),
            ],
          },
        );
        await using server = serveRoutes(route);
        const send = async (body: string) =>
          await server.fetch(
            new Request("http://localhost/", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body,
            }),
          );
        const visible = deploymentEnabled && enrolled;
        expect((await send("{}")).status).toBe(visible ? 422 : 404);
        expect((await send('{"required":"valid"}')).status).toBe(
          visible ? 200 : 404,
        );
        expect(executions).toBe(visible ? 1 : 0);
      }
    }
  });

  test("a challenged access token hears its challenge, an ended session that it ended; any other refusal sees no route", async () => {
    for (const [refusal, challenge, expected] of [
      [{ statusCode: 403 }, 'Bearer error="insufficient_scope"', 403],
      [
        { statusCode: 401, refused: "token" },
        'Bearer error="invalid_token"',
        401,
      ],
      [{ statusCode: 401, refused: "ended_session" }, undefined, 401],
      [{ statusCode: 403 }, undefined, 404],
      [{ statusCode: 401, refused: "token" }, undefined, 404],
      [{ statusCode: 401, refused: "no_session" }, undefined, 404],
    ] as const) {
      const route = routes(
        {
          "/": {
            POST: defineEndpoint.public({ effect: "read" }, () => "served"),
          },
        },
        {
          middleware: [
            featureAccessGate(FEATURE_ID, {
              resolveAuth: async (ctx) => {
                if (challenge !== undefined) {
                  ctx.set.headers["www-authenticate"] = challenge;
                }
                return { ok: false, ...refusal };
              },
            }),
          ],
        },
      );
      await using server = serveRoutes(route);
      const response = await server.fetch(
        new Request("http://localhost/", { method: "POST" }),
      );
      expect(response.status).toBe(expected);
      expect(response.headers.get("www-authenticate")).toBe(challenge ?? null);
    }
  });
});

describe("time billing over REST", () => {
  test.each(Object.entries(TIME_BILLING_ROUTES))(
    "%s answers every route like any disabled flagged route while the flag is off",
    async (_name, route) => {
      const disabled = await disabledFlagResponse();
      expect(disabled.status).toBe(404);
      const requests = requestsFor(route);
      expect(requests.length).toBeGreaterThan(0);

      await using server = serveRoutes(route);
      const responses = await withTimeBilling(false, async () =>
        Promise.all(
          requests.map(async (request) =>
            describeResponse(await server.fetch(request)),
          ),
        ),
      );

      for (const response of responses) {
        expect(response).toEqual(disabled);
      }
    },
  );

  test.each(Object.entries(TIME_BILLING_ROUTES))(
    "%s hides every route from unauthenticated callers once the flag is on",
    async (_name, route) => {
      const requests = requestsFor(route);

      await using server = serveRoutes(route);
      const statuses = await withTimeBilling(true, async () =>
        Promise.all(
          requests.map(async (request) => (await server.fetch(request)).status),
        ),
      );

      // No authenticated principal can hold a feature enrolment.
      for (const status of statuses) {
        expect(status).toBe(404);
      }
    },
  );
});

describe("native time billing admission", () => {
  test("native routes keep their missing-credential 401 protocol behind the deployment flag", async () => {
    for (const enabled of [false, true]) {
      await withTimeBilling(enabled, async () => {
        await using server = serveRoutes(desktopTimeEntriesRoute);
        for (const entry of NATIVE_TIME_BILLING_ROUTES) {
          const response = await server.fetch(
            new Request(`http://localhost${entry.path}`, {
              method: entry.method,
              ...(entry.body === undefined
                ? {}
                : {
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(entry.body),
                  }),
            }),
          );
          expect(response.status).not.toBe(422);
          expect({
            method: entry.method,
            path: entry.path,
            status: response.status,
          }).toEqual({
            method: entry.method,
            path: entry.path,
            status: enabled ? 401 : 404,
          });
        }
        // A withdrawal asks for the linked credential whatever the flag says;
        // with the flag off anything else, malformed or not, is absent.
        // With the flag on the route answers as it always does; only its
        // absence is asserted there for a body it cannot read.
        for (const [body, readable, disabledStatus] of [
          [JSON.stringify({ type: "withdraw_consent" }), true, 401],
          [
            JSON.stringify({ type: "grant_consent", revision: null }),
            true,
            404,
          ],
          [
            JSON.stringify({
              type: "set_preference",
              revision: null,
              preference: "Shorter",
            }),
            true,
            404,
          ],
          [
            JSON.stringify({ type: "withdraw_consent", extra: true }),
            false,
            404,
          ],
          // A withdrawal padded past the gate's bound is not read while off.
          [
            `${JSON.stringify({ type: "withdraw_consent" })}${" ".repeat(64)}`,
            true,
            404,
          ],
          ["{not json", false, 404],
          ["", false, 404],
        ] as const) {
          const response = await server.fetch(
            new Request(`http://localhost${CONSENT_SETTINGS_ROUTE.path}`, {
              method: CONSENT_SETTINGS_ROUTE.method,
              headers: { "content-type": "application/json" },
              body,
            }),
          );
          if (enabled && !readable) {
            expect({ body, status: response.status }).not.toEqual({
              body,
              status: 404,
            });
            continue;
          }
          expect({ enabled, body, status: response.status }).toEqual({
            enabled,
            body,
            status: enabled ? 401 : disabledStatus,
          });
        }
      });
    }
  });

  test("all native billing endpoints deny unenrolled credentials before database or model work", async () => {
    await withTimeBilling(true, async () => {
      for (const missing of ["time-billing", "activity-timeline"] as const) {
        let databaseCalls = 0;
        let authorized = 0;
        const authorizeAccount = async (request: Request) => {
          authorized += 1;
          const device = await createDesktopDeviceSigner();
          return Result.ok({
            organizationId: toSafeId<"organization">(ORGANIZATION_ID),
            userId: toSafeId<"user">(USER_ID),
            keyId: "linked-desktop",
            memberRole: sessionMemberRole("member"),
            scopedDb: async () => {
              databaseCalls += 1;
              return panic("Denied native request reached the database");
            },
            consumedProof: await claimFixtureDeviceProof({
              request: await device.signRequest({
                request,
                credential: "time-billing-admission",
              }),
              deviceJkt: device.deviceJkt,
              keyId: "linked-desktop",
              credential: "time-billing-admission",
            }),
            featureAccessSnapshot: createFeatureAccessSnapshot({
              userId: USER_ID,
              organizationId: ORGANIZATION_ID,
              decisions: new Map(
                ["time-billing", "activity-timeline"].map((featureId) => [
                  featureId,
                  decideFeatureAccess({
                    registry: FEATURE_REGISTRY,
                    featureId,
                    userId: USER_ID,
                    organizationId: ORGANIZATION_ID,
                    membership: true,
                    user: { email: "member@example.test", emailVerified: true },
                    deploymentEnabled: true,
                    grants: {},
                    enrolments: (["time-billing", "activity-timeline"] as const)
                      .filter((enrolled) => enrolled !== missing)
                      .map((enrolled) => ({
                        userId: USER_ID,
                        organizationId: ORGANIZATION_ID,
                        featureId: enrolled,
                      })),
                  }),
                ]),
              ),
            }),
          });
        };
        const endpoints = [
          createDesktopBillingDraftSettingsReadEndpoint(authorizeAccount),
          createDesktopBillingDraftEndpoint({ authorizeAccount }),
        ];
        const cases = [
          ...NATIVE_TIME_BILLING_ROUTES.map((entry, index) => ({
            ...entry,
            endpoint:
              endpoints.at(index) ?? panic("Native case lost its endpoint"),
          })),
          ...FEATURE_SETTINGS_CHANGES.map((body) => ({
            ...CONSENT_SETTINGS_ROUTE,
            body,
            endpoint:
              createDesktopBillingDraftSettingsUpdateEndpoint(authorizeAccount),
          })),
        ];
        for (const entry of cases) {
          await using server = serveRoutes([
            {
              method: entry.method,
              path: entry.path,
              middleware: [],
              definition: entry.endpoint,
            },
          ]);
          const response = await server.fetch(
            new Request(`http://localhost${entry.path}`, {
              method: entry.method,
              ...(entry.body === undefined
                ? {}
                : {
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(entry.body),
                  }),
            }),
          );
          expect(response.status).not.toBe(422);
          expect({
            missing,
            path: entry.path,
            status: response.status,
          }).toEqual({ missing, path: entry.path, status: 403 });
        }
        expect(authorized).toBe(cases.length);
        expect(databaseCalls).toBe(0);
      }
    });
  });
});

describe("time billing on agent surfaces", () => {
  test("tool discovery requires the caller's own enrolment in the current organization", async () => {
    await withTimeBilling(true, async () => {
      for (const mode of MCP_MODES) {
        for (const toolName of timeBillingToolNames(mode)) {
          expect(
            await getMcpToolDefinition(toolName, enrolledContext(), mode),
          ).toBeDefined();
          for (const context of [
            { ...enrolledContext(), featureAccessSnapshot: snapshotFor(false) },
            { ...enrolledContext(), userId: "colleague" },
            { ...enrolledContext(), organizationId: "another_organization" },
          ]) {
            expect(
              await getMcpToolDefinition(
                toolName,
                asTestRaw<AuthorizedMcpRequestContext>(context),
                mode,
              ),
            ).toBeUndefined();
            const result = await handleMcpToolCall({
              toolName: uncheckedMcpToolName(
                toolName,
                "sends {} to each time-billing tool the mode lists, refused before its input is read",
              ),
              args: {},
              context: asTestRaw<AuthorizedMcpRequestContext>(context),
              mode,
            });
            expect(errorOf(result).code).toBe("unknown_tool");
          }
        }
      }
    });
  });

  test("the tool list the CLI builds from omits every time billing tool and capability while the flag is off", async () => {
    const expectedCapabilities = await featureOmittedCapabilityIds(
      (feature) => feature !== FLAG,
      enrolledContext(),
    );
    expect(expectedCapabilities).toContain("time-entries.create");
    expect(expectedCapabilities).toContain("invoices.create");
    expect(expectedCapabilities).toContain("client-invoices.create");
    expect(expectedCapabilities).toContain("client-invoices.prefill");

    await withTimeBilling(false, async () => {
      for (const mode of MCP_MODES) {
        const omitted = mcpOmittedToolNamesByReason({
          context: enrolledContext(),
          grantedScopes: MCP_ALL_RESOURCE_SCOPES,
          mode,
        });
        for (const name of timeBillingToolNames(mode)) {
          expect(omitted.feature).toContain(name);
        }
      }
      expect(timeBillingToolNames("default").length).toBeGreaterThan(0);
      const omittedCapabilities = await featureOmittedCapabilityIds(
        undefined,
        enrolledContext(),
      );
      for (const id of expectedCapabilities) {
        expect(omittedCapabilities).toContain(id);
      }
    });
  });

  test("the tool list offers every time billing tool and capability once the flag is on", async () => {
    await withTimeBilling(true, async () => {
      for (const mode of MCP_MODES) {
        const omitted = mcpOmittedToolNamesByReason({
          context: enrolledContext(),
          grantedScopes: MCP_ALL_RESOURCE_SCOPES,
          mode,
        });
        for (const name of timeBillingToolNames(mode)) {
          expect(omitted.feature).not.toContain(name);
        }
      }
      const omittedCapabilities = await featureOmittedCapabilityIds(
        undefined,
        enrolledContext(),
      );
      const offTimeBilling = await featureOmittedCapabilityIds(
        (feature) => feature !== FLAG,
        enrolledContext(),
      );
      for (const id of offTimeBilling) {
        expect(omittedCapabilities).not.toContain(id);
      }
    });
  });

  // The REST gate is route middleware capability executors do not pass through; the
  // catalog's feature tag is what refuses a guessed id.
  test("capability executors refuse every time billing capability while the flag is off and passes it on once on", async () => {
    const capabilities = await featureOmittedCapabilityIds(
      (feature) => feature !== FLAG,
      enrolledContext(),
    );
    expect(capabilities).toContain("invoices.list");
    expect(capabilities).toContain("invoices.pdf.export");

    const refusalWith = async (enabled: boolean, capability: string) => {
      const entry = capabilityCatalog.find(
        (candidate) => candidate.id === capability,
      );
      const access = entry?.access;
      if (access !== "read" && access !== "write") {
        panic("Test capability access is not registered");
      }
      return await withTimeBilling(enabled, async () =>
        errorOf(
          await handleMcpToolCall({
            args: { capability, input: {} },
            mode: "advanced",
            context: { ...enrolledContext(), grantedScopes: [] },
            toolName: MCP_CAPABILITY_EXECUTORS[access],
          }),
        ),
      );
    };

    for (const capability of capabilities) {
      expect({
        capability,
        error: await refusalWith(false, capability),
      }).toEqual({
        capability,
        error: { code: "feature_disabled", message: FEATURE_DISABLED_MESSAGE },
      });
      // Past the flag, a later gate (transport or the empty grant's scope)
      // answers instead.
      expect({
        capability,
        message: (await refusalWith(true, capability)).message,
      }).not.toEqual({ capability, message: FEATURE_DISABLED_MESSAGE });
    }
  });
});

describe("feature access from the request's member lookup", () => {
  const organizationId = toSafeId<"organization">(ORGANIZATION_ID);
  const userId = toSafeId<"user">(USER_ID);
  // What the standalone resolver decides from the same facts: a deleted
  // account has no identity and no enrolments.
  const resolverDecision = ({
    deleted,
    verified,
    enrolled,
  }: {
    deleted: boolean;
    verified: boolean;
    enrolled: boolean;
  }) =>
    decideFeatureAccess({
      registry: FEATURE_REGISTRY,
      featureId: FEATURE_ID,
      userId: USER_ID,
      organizationId: ORGANIZATION_ID,
      membership: !deleted,
      user: deleted
        ? null
        : { email: "member@example.test", emailVerified: verified },
      grants: {},
      enrolments:
        deleted || !enrolled
          ? []
          : [
              {
                userId: USER_ID,
                organizationId: ORGANIZATION_ID,
                featureId: FEATURE_ID,
              },
            ],
      deploymentEnabled: true,
    });

  test("matches the standalone resolver for enrolled, unverified, unenrolled and deleted callers", async () => {
    for (const deleted of [false, true]) {
      for (const verified of [false, true]) {
        for (const enrolled of [false, true]) {
          const snapshot = await withTimeBilling(true, async () =>
            featureAccessSnapshotFromAuthorization({
              organizationId,
              userId,
              authorization: {
                email: "member@example.test",
                emailVerified: verified,
                userDeleted: deleted,
                enrolledFeatureIds: enrolled ? [FEATURE_ID] : [],
              },
            }),
          );
          expect({
            deleted,
            verified,
            enrolled,
            decision: snapshot.decisions.get(FEATURE_ID),
          }).toEqual({
            deleted,
            verified,
            enrolled,
            decision: resolverDecision({ deleted, verified, enrolled }),
          });
        }
      }
    }
  });

  test("a deleted account keeps no enrolment, so it is never enabled", async () => {
    const snapshot = await withTimeBilling(true, async () =>
      featureAccessSnapshotFromAuthorization({
        organizationId,
        userId,
        authorization: {
          email: "member@example.test",
          emailVerified: true,
          userDeleted: true,
          enrolledFeatureIds: [FEATURE_ID],
        },
      }),
    );
    expect(snapshot.decisions.get(FEATURE_ID)?.status).not.toBe("enabled");
  });
});
