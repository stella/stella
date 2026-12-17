import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import {
  DESKTOP_FEATURE_ACCESS_PATH,
  DESKTOP_FEATURE_IDS,
} from "@stll/api-contract/desktop-feature-access";
import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";
import { roles } from "@stll/permissions";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import type { RouteEntry } from "@/api/http/route";
import { toSafeId } from "@/api/lib/branded-types";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
import { isMemberRole } from "@/api/lib/member-roles";
import type { MemberRole } from "@/api/lib/member-roles";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import {
  hasMemberPermission,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { isRecord } from "@/api/lib/type-guards";
import {
  claimFixtureDeviceProof,
  createDesktopDeviceSigner,
} from "@/api/tests/helpers/desktop-device-proof";
import { serveForTest } from "@/api/tests/helpers/test-server";

import { createDesktopFeatureAccessReadEndpoint } from "./read";
import { desktopFeatureAccessRoute } from "./routes";

const ORGANIZATION_ID = "org_test";
const USER_ID = "user_test";
const MEMBER_ROLES = Object.keys(roles).filter(isMemberRole);
const MEMBER_EMAIL = "member@example.test";

type Caller = { email: string; emailVerified: boolean } | null;
const testState = createTestState({ file: import.meta.path, config: env });

const serve = (table: readonly RouteEntry[]) =>
  serveForTest(createHttpApp({ routes: table, middleware: [errorBoundary] }));

type ReadAsOptions = {
  caller: Caller;
  organizationId?: string;
  /** The member's own enrolments, all in ORGANIZATION_ID. */
  enrolled?: readonly SelfServeFeatureId[];
  memberRole?: MemberRole;
};

const readAs = async ({
  caller,
  organizationId = ORGANIZATION_ID,
  enrolled = ["time-billing", "activity-timeline"],
  memberRole = "member",
}: ReadAsOptions) => {
  const accountOrganizationId = toSafeId<"organization">(organizationId);

  const device = await createDesktopDeviceSigner();
  const endpoint = createDesktopFeatureAccessReadEndpoint({
    authorizeAccount: async (request) =>
      Result.ok({
        consumedProof: await claimFixtureDeviceProof({
          request: await device.signRequest({
            request,
            credential: "fixture-credential",
          }),
          deviceJkt: device.deviceJkt,
          keyId: "key_test",
          credential: "fixture-credential",
        }),
        organizationId: accountOrganizationId,
        userId: toSafeId<"user">(USER_ID),
        keyId: "key_test",
        memberRole: sessionMemberRole(memberRole),
        featureAccessSnapshot: buildFeatureAccessSnapshot({
          organizationId,
          userId: "user_test",
          identity: caller,
          enrolments: enrolled.map((featureId) => ({
            featureId,
            organizationId: ORGANIZATION_ID,
            userId: USER_ID,
          })),
        }),
        scopedDb: async () =>
          panic(
            "Feature access must reuse authorized identity without querying scopedDb",
          ),
      }),
  });
  await using server = serve(
    routes({ [DESKTOP_FEATURE_ACCESS_PATH]: { GET: endpoint } }),
  );
  testState.setConfig("FEATURE_TIME_BILLING", true);
  // An operator grant no longer admits the self-serve activity timeline.
  testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
    "activity-timeline": [
      {
        type: "member",
        organizationId: ORGANIZATION_ID,
        email: MEMBER_EMAIL,
      },
    ],
  });
  const response = await server.fetch(
    new Request(`http://localhost${DESKTOP_FEATURE_ACCESS_PATH}`),
  );
  expect(response.status).toBe(200);
  return await response.json();
};

test("feature access requires the desktop account credential", async () => {
  await using server = serve(desktopFeatureAccessRoute);
  for (const authorization of [
    undefined,
    "Bearer unrelated-credential",
    "Basic stella_dr_key",
  ]) {
    const response = await server.fetch(
      new Request(`http://localhost${DESKTOP_FEATURE_ACCESS_PATH}`, {
        headers: authorization ? { authorization } : {},
      }),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      message: "Reconnect desktop to your account",
    });
  }
});

test("a member enrolled in time billing and the activity timeline sees it enabled", async () => {
  const body = await readAs({
    caller: { email: MEMBER_EMAIL, emailVerified: true },
  });
  expect(body).toStrictEqual({
    features: {
      "activity-timeline": { status: "enabled" },
      "desktop-dictation": { status: "enabled" },
      "desktop-dictation-cloud": { status: "enabled" },
      "desktop-dictation-retaining-models": { status: "enabled" },
      "local-agents": { status: "hidden" },
    },
    aiUse: { status: "permitted" },
  });
});

test("an enrolled member sees the feature enabled without reading identity again", async () => {
  const body = await readAs({
    caller: { email: MEMBER_EMAIL, emailVerified: true },
  });
  expect(body).toStrictEqual({
    features: {
      "activity-timeline": { status: "enabled" },
      "desktop-dictation": { status: "enabled" },
      "desktop-dictation-cloud": { status: "enabled" },
      "desktop-dictation-retaining-models": { status: "enabled" },
      "local-agents": { status: "hidden" },
    },
    aiUse: { status: "permitted" },
  });
});

test("a member enrolled in the activity timeline without time billing sees it hidden", async () => {
  const body = await readAs({
    caller: { email: MEMBER_EMAIL, emailVerified: true },
    enrolled: ["activity-timeline"],
  });
  expect(body).toStrictEqual({
    features: {
      "activity-timeline": { status: "hidden" },
      "desktop-dictation": { status: "enabled" },
      "desktop-dictation-cloud": { status: "enabled" },
      "desktop-dictation-retaining-models": { status: "enabled" },
      "local-agents": { status: "hidden" },
    },
    aiUse: { status: "permitted" },
  });
});

test("an enrolment does not cross the desktop account organization", async () => {
  const caller = { email: MEMBER_EMAIL, emailVerified: true };
  expect(await readAs({ caller })).toMatchObject({
    features: { "activity-timeline": { status: "enabled" } },
  });
  expect(await readAs({ caller, organizationId: "org_other" })).toMatchObject({
    features: { "activity-timeline": { status: "hidden" } },
  });
});

test("a granted member who did not turn the activity timeline on sees only dictation enabled", async () => {
  expect(
    await readAs({
      caller: { email: MEMBER_EMAIL, emailVerified: true },
      enrolled: ["time-billing"],
    }),
  ).toStrictEqual({
    features: {
      "activity-timeline": { status: "hidden" },
      "desktop-dictation": { status: "enabled" },
      "desktop-dictation-cloud": { status: "enabled" },
      "desktop-dictation-retaining-models": { status: "enabled" },
      "local-agents": { status: "hidden" },
    },
    aiUse: { status: "permitted" },
  });
});

test("an unverified or deleted caller sees every feature hidden", async () => {
  for (const caller of [{ email: MEMBER_EMAIL, emailVerified: false }, null]) {
    expect(await readAs({ caller })).toStrictEqual({
      features: {
        "activity-timeline": { status: "hidden" },
        "desktop-dictation": { status: "hidden" },
        "desktop-dictation-cloud": { status: "hidden" },
        "desktop-dictation-retaining-models": { status: "hidden" },
        "local-agents": { status: "hidden" },
      },
      aiUse: { status: "permitted" },
    });
  }
});

test("the response decides every desktop feature and nothing else", async () => {
  const body: unknown = await readAs({
    caller: { email: MEMBER_EMAIL, emailVerified: true },
  });
  const features = isRecord(body) ? body["features"] : undefined;
  expect(
    isRecord(features) ? Object.keys(features).toSorted() : features,
  ).toEqual([...DESKTOP_FEATURE_IDS].toSorted());
});

test("the answer says for every role what the AI endpoints check", async () => {
  const statuses = new Map<MemberRole, unknown>();
  for (const memberRole of MEMBER_ROLES) {
    const body: unknown = await readAs({
      caller: { email: MEMBER_EMAIL, emailVerified: true },
      memberRole,
    });
    statuses.set(memberRole, isRecord(body) ? body["aiUse"] : undefined);
    expect(statuses.get(memberRole)).toEqual({
      status: hasMemberPermission(sessionMemberRole(memberRole), {
        chat: ["create"],
      })
        ? "permitted"
        : "withheld",
    });
  }
  expect(statuses.get("member")).toEqual({ status: "permitted" });
  expect(statuses.get("external")).toEqual({ status: "withheld" });
});
