import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as v from "valibot";

import { MAX_PIN_BYTES, snapshotKey } from "@stll/api-contract/pin-sync";

import { clipboardPinEnvelopes } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { toSafeId } from "@/api/lib/branded-types";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  claimFixtureDeviceProof,
  createDesktopDeviceSigner,
} from "@/api/tests/helpers/desktop-device-proof";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import { unique } from "@/api/tests/helpers/sso-identity-provider";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";

import { createPinPublisher } from "./publish";
import { pinSyncRoute } from "./routes";

// timeout: create the in-process authentication database and run migrations.
beforeAll(
  async () => {
    await initAgentAuthTestDb();
  },
  { timeout: 120_000 },
);
afterAll(async () => await releaseAgentAuthTestDb());

// timeout: sign in through the real authentication and organization routes.
test(
  "an explicit desktop publication replaces one selection and removal empties it",
  async () => {
    const testDb = await initAgentAuthTestDb();
    const member = await createHumanSession({
      email: `pins-${unique()}@example.test`,
      orgName: `Firm ${unique()}`,
      orgSlugPrefix: "pin-sync",
    });
    const { userId } = member;
    const organizationId = toSafeId<"organization">(member.organizationId);
    const scopedDb = driverScopedDb(
      createScopedDb(testDb, [], organizationId, userId),
    );
    const device = await createDesktopDeviceSigner();
    const endpoint = createPinPublisher(async (request) =>
      Result.ok({
        featureAccessSnapshot: buildFeatureAccessSnapshot({
          organizationId,
          userId,
          identity: {
            email: `${userId}@example.test`,
            emailVerified: true,
          },
          enrolments: [],
        }),
        consumedProof: await claimFixtureDeviceProof({
          request: await device.signRequest({
            request,
            credential: "fixture-credential",
          }),
          deviceJkt: device.deviceJkt,
          keyId: "test-only",
          credential: "fixture-credential",
        }),
        scopedDb,
        userId,
        organizationId,
        keyId: "test-only",
        memberRole: sessionMemberRole("member"),
      }),
    );
    await using server = serveForTest(
      createHttpApp({
        routes: routes({ "/v1/desktop/pin-sync": { POST: endpoint } }),
        middleware: [errorBoundary],
      }),
    );
    const send = async (body: Record<string, unknown>, expected?: unknown) => {
      const response = await server.fetch(
        new Request("http://localhost/v1/desktop/pin-sync", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      expect(response.status).toBe(200);
      const value: unknown = await response.json();
      if (body["type"] !== "prepare") {
        expect(value).toEqual(expected ?? { saved: true });
      }
      return value;
    };
    await using api = serveRoutesForTest(pinSyncRoute);
    const load = async () => {
      const response = await api.fetch(
        new Request("http://localhost/v1/desktop/pin-sync", {
          headers: {
            cookie: member.cookieHeader,
            origin: "http://localhost:3000",
          },
        }),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return await response.json();
    };
    expect(await load()).toEqual({ envelope: null });
    await send({ type: "receive" }, { envelope: null });
    const keys = new Set<string>();
    for (const size of [29, MAX_PIN_BYTES]) {
      const { salt, key } = v.parse(
        v.strictObject({ salt: v.string(), key: snapshotKey }),
        await send({ type: "prepare" }),
      );
      keys.add(key);
      const ciphertext = Buffer.alloc(size, 17).toString("base64");
      await send({ type: "replace", salt, ciphertext });
      await send(
        { type: "receive" },
        { envelope: { key, ciphertext, userId, organizationId } },
      );
      expect(await load()).toEqual({
        envelope: { key, ciphertext, userId, organizationId },
      });
      const stored = await testDb.select().from(clipboardPinEnvelopes);
      expect(stored).toHaveLength(1);
      expect(stored.at(0)?.ciphertext).toEqual(
        Buffer.concat([
          Buffer.from(salt, "hex"),
          Buffer.from(ciphertext, "base64"),
        ]),
      );
    }
    expect(keys.size).toBe(2);
    await send({ type: "remove" });
    expect(await load()).toEqual({ envelope: null });
    await send({ type: "receive" }, { envelope: null });
  },
  { timeout: 120_000 },
);
