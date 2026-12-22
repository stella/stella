import { makeSignature } from "better-auth/crypto";
import { RedisClient } from "bun";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { SANCTIONS_SOURCES } from "@stll/sanctions";
import type { SanctionsEntry } from "@stll/sanctions";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/node";
import { waitFor } from "@stll/test-kit";

import {
  sanctionsEditionEntries,
  sanctionsEditions,
  sanctionsEntryPayloads,
  sanctionsSources,
} from "@/api/db/schema";
import { CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import { getAuth } from "@/api/lib/auth";
import { toSafeId } from "@/api/lib/branded-types";
import { API_RATE_LIMITS } from "@/api/lib/limits";
import { sharedSanctionsMatcherPool } from "@/api/lib/lists/sanctions/matcher-pool";
import {
  SANCTIONS_SOURCE_CONFIG,
  sanctionsSourceIds,
} from "@/api/lib/lists/sanctions/source-config";
import {
  closeRateLimitStore,
  connectRateLimitStore,
  RedisRateLimitContext,
} from "@/api/lib/rate-limit/redis-context";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { ORGANIZATION_DELETION_FOR_TEST_SQL } from "@/api/tests/helpers/organization-deletion";
import { serveForTest } from "@/api/tests/helpers/test-server";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const MATCHER_DEADLINE_MS = 10_000;
const hash = (value: string) => hashSha256Hex(value);

describe.skipIf(!runPostgresTests)("production sanctions mount", () => {
  test("production sanctions search is anonymous and independent of signed-in tenant context", async () => {
    if (databaseUrl === undefined) {
      throw new TypeError("DATABASE_URL is required");
    }
    const now = new Date();
    setSystemTime(now);
    const counters = new Map<string, number>();
    const send = spyOn(RedisClient.prototype, "send").mockImplementation(
      async (command, args) => {
        if (command !== "EVAL") {
          throw new TypeError(`Unexpected Redis command ${command}`);
        }
        const key = args.at(2);
        if (typeof key !== "string") {
          throw new TypeError("Expected a Redis rate limit key");
        }
        const count = (counters.get(key) ?? 0) + 1;
        counters.set(key, count);
        return [count, 60_000];
      },
    );
    // The server opens the limiter store before it serves, and no request
    // waits for that connect: start from the opened store. The connection is
    // real; its commands answer from `counters`.
    closeRateLimitStore();
    connectRateLimitStore();
    const probe = new RedisRateLimitContext({ failurePolicy: "fail_closed" });
    // This test is about the mount, not latency: the request deadline is
    // covered on a manual clock in the screening service tests.
    const runMatcher = sharedSanctionsMatcherPool.run;
    const matcherRun = spyOn(
      sharedSanctionsMatcherPool,
      "run",
    ).mockImplementation(
      async (operation, options) =>
        await runMatcher(operation, {
          deadlineMs: MATCHER_DEADLINE_MS,
          ...options,
        }),
    );
    try {
      await waitFor(
        () => (probe.storeStatus() === "ready" ? true : undefined),
        { description: "the startup connect completes" },
      );
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db, sql: owner } = openClient();
        const snapshots = await db.select().from(sanctionsSources);
        const editions = sanctionsSourceIds().map((source) => ({
          source,
          id: toSafeId<"sanctionsEdition">(Bun.randomUUIDv7()),
        }));
        const tenants = ["CZ", "SK"].map((jurisdiction) => ({
          jurisdiction,
          id: Bun.randomUUIDv7(),
          user: Bun.randomUUIDv7(),
          token: Bun.randomUUIDv7(),
        }));
        const payload = {
          source: "eu",
          issuer: SANCTIONS_SOURCES.eu.issuer,
          sourceId: Bun.randomUUIDv7(),
          entityType: "person",
          names: [{ name: "Ivan Petrovich Sidorov", quality: "strong" }],
          birthDates: [],
          nationalities: [],
          identifiers: [],
          addresses: [],
          referenceNumber: null,
          programme: null,
          legalBasis: null,
          listedOn: null,
          sourceUrl: "https://lists.example/eu",
        } as const satisfies SanctionsEntry;
        const contentHash = hash(JSON.stringify(payload));
        try {
          for (const { source, id } of editions) {
            await db
              .insert(sanctionsSources)
              .values({
                id: source,
                issuer: SANCTIONS_SOURCE_CONFIG[source].issuer,
                markerUrl: SANCTIONS_SOURCE_CONFIG[source].markerUrl,
              })
              .onConflictDoNothing();
            await db.insert(sanctionsEditions).values({
              id,
              sourceId: source,
              markerKey: hash(id),
              contentHash: hash(`${id}:edition`),
              publishedAt: "2026-10-02",
              entryCount: source === "eu" ? 1 : 0,
              state: "ready",
            });
            await db
              .update(sanctionsSources)
              .set({
                activeEditionId: id,
                heldEditionId: null,
                heldGuardCode: null,
                heldAt: null,
                lastSuccessfulVerifiedAt: now,
                lastCheckedAt: now,
              })
              .where(eq(sanctionsSources.id, source));
          }
          await db
            .insert(sanctionsEntryPayloads)
            .values({ contentHash, payload });
          const eu = editions.find(({ source }) => source === "eu");
          if (eu === undefined) {
            throw new TypeError("Missing EU edition");
          }
          await db.insert(sanctionsEditionEntries).values({
            editionId: eu.id,
            sourceEntryId: payload.sourceId,
            contentHash,
          });
          for (const tenant of tenants) {
            await owner`INSERT INTO organization (id, name, slug, created_at) VALUES (${tenant.id}, 'Mount tenant', ${tenant.id}, now())`;
            await owner`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${tenant.user}, 'Mount user', ${`${tenant.user}@example.invalid`}, true, now(), now())`;
            await owner`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${Bun.randomUUIDv7()}, ${tenant.id}, ${tenant.user}, 'owner', now())`;
            await owner`INSERT INTO session (id, token, user_id, active_organization_id, expires_at, created_at, updated_at) VALUES (${Bun.randomUUIDv7()}, ${tenant.token}, ${tenant.user}, ${tenant.id}, ${new Date(now.getTime() + 86_400_000)}, now(), now())`;
            await owner`INSERT INTO organization_settings (id, organization_id, practice_jurisdictions) VALUES (${Bun.randomUUIDv7()}, ${tenant.id}, ${JSON.stringify([tenant.jurisdiction])}::text::jsonb)`;
          }
          const { publicSanctionsResponseSchema } =
            await import("@/api/handlers/sanctions/search-response");
          const { apiApp } = await import("@/api/server");
          await using api = serveForTest(apiApp);
          for (const { source, id } of editions) {
            const warmed = await sharedSanctionsMatcherPool.run(
              async (session) =>
                await session.match({
                  source,
                  editionId: id,
                  list: {
                    version: {
                      source,
                      publishedAt: "2026-10-02",
                      fileId: null,
                    },
                    entries: source === "eu" ? [payload] : [],
                  },
                  query: { name: "Cache Warmup", entityType: "organisation" },
                  cutoff: 0.8,
                  limit: 10,
                }),
            );
            expect(warmed.status).toBe("completed");
            if (warmed.status !== "completed") {
              throw new TypeError("Sanctions matcher warmup unavailable");
            }
            expect(warmed.value.status).toBe("screened");
          }
          const auth = getAuth();
          const authContext = await auth.$context;
          const cookies = await Promise.all(
            tenants.map(async (tenant) => {
              const cookie = `${authContext.authCookies.sessionToken.name}=${encodeURIComponent(`${tenant.token}.${await makeSignature(tenant.token, authContext.secret)}`)}`;
              const resolved = await auth.api.getSession({
                headers: new Headers({ cookie }),
              });
              expect(resolved?.session.activeOrganizationId).toBe(tenant.id);
              return cookie;
            }),
          );
          const expiredTenant = tenants.at(0);
          if (expiredTenant === undefined) {
            throw new TypeError("Missing session tenant");
          }
          const expiredToken = Bun.randomUUIDv7();
          await owner`INSERT INTO session (id, token, user_id, active_organization_id, expires_at, created_at, updated_at) VALUES (${Bun.randomUUIDv7()}, ${expiredToken}, ${expiredTenant.user}, ${expiredTenant.id}, ${new Date(now.getTime() - 86_400_000)}, now(), now())`;
          const expiredCookie = `${authContext.authCookies.sessionToken.name}=${encodeURIComponent(`${expiredToken}.${await makeSignature(expiredToken, authContext.secret)}`)}`;
          expect(
            await auth.api.getSession({
              headers: new Headers({ cookie: expiredCookie }),
            }),
          ).toBeNull();
          const search = async (cookie?: string) => {
            const response = await api.fetch(
              new Request("http://localhost/v1/sanctions/search", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  ...(cookie === undefined ? {} : { cookie }),
                },
                body: JSON.stringify({
                  subject: {
                    type: "person",
                    firstName: "Ivan",
                    lastName: "Sidorov",
                  },
                }),
              }),
            );
            expect(response.headers.get(CACHE_CONTROL_HEADER)).toBe(
              PRIVATE_CACHE_CONTROL,
            );
            return response;
          };
          const outcomes: string[] = [];
          for (const cookie of [
            undefined,
            ...cookies,
            expiredCookie,
            `${authContext.authCookies.sessionToken.name}=invalid`,
          ]) {
            const response = await search(cookie);
            expect(response.status).toBe(200);
            const parsed = v.safeParse(
              publicSanctionsResponseSchema[200],
              await response.json(),
            );
            expect(parsed.issues).toBeUndefined();
            if (!parsed.success) {
              throw new TypeError("Sanctions answer broke its schema");
            }
            const body = parsed.output;
            expect(body.status).toBe("possible-match");
            outcomes.push(JSON.stringify(body));
          }
          expect(outcomes.every((body) => body === outcomes.at(0))).toBe(true);
          let transportRequests = 0;
          for (const cookie of [undefined, cookies.at(0)]) {
            for (const malformed of [
              {
                contentType: "application/json",
                body: '{"subject":"PrivateParseQzxv",}',
                status: 400,
              },
              {
                contentType: "application/json",
                body: '{"subject":{"name":"PrivateParseQzxv"',
                status: 400,
              },
              {
                contentType: "application/octet-stream",
                body: "PrivateParseQzxv",
                status: 422,
              },
            ]) {
              const response = await api.fetch(
                new Request("http://localhost/v1/sanctions/search", {
                  method: "POST",
                  headers: {
                    "content-type": malformed.contentType,
                    ...(cookie === undefined ? {} : { cookie }),
                  },
                  body: malformed.body,
                }),
              );
              expect(response.status).toBe(malformed.status);
              expect(response.headers.get(CACHE_CONTROL_HEADER)).toBe(
                PRIVATE_CACHE_CONTROL,
              );
              expect(await response.text()).not.toContain("PrivateParseQzxv");
              transportRequests += 1;
            }
          }
          for (
            let count = outcomes.length + transportRequests;
            count < API_RATE_LIMITS.publicSanctionsSearch.max;
            count += 1
          ) {
            expect(
              (await search(cookies.at(count % cookies.length))).status,
            ).toBe(200);
          }
          expect((await search(cookies.at(0))).status).toBe(429);
          expect((await search()).status).toBe(429);
        } finally {
          for (const tenant of tenants) {
            // Parent-first teardown lets owner memberships cascade after the organization is gone.
            await owner.unsafe(ORGANIZATION_DELETION_FOR_TEST_SQL("$1"), [
              tenant.id,
            ]);
            await owner`DELETE FROM "user" WHERE id = ${tenant.user}`;
          }
          for (const { source } of editions) {
            const snapshot = snapshots.find(({ id }) => id === source);
            await db
              .update(sanctionsSources)
              .set(snapshot ?? { activeEditionId: null })
              .where(eq(sanctionsSources.id, source));
          }
          await db.delete(sanctionsEditionEntries).where(
            inArray(
              sanctionsEditionEntries.editionId,
              editions.map(({ id }) => id),
            ),
          );
          await db
            .delete(sanctionsEntryPayloads)
            .where(eq(sanctionsEntryPayloads.contentHash, contentHash));
          await db.delete(sanctionsEditions).where(
            inArray(
              sanctionsEditions.id,
              editions.map(({ id }) => id),
            ),
          );
          const added = editions
            .filter(({ source }) => !snapshots.some(({ id }) => id === source))
            .map(({ source }) => source);
          if (added.length > 0) {
            await db
              .delete(sanctionsSources)
              .where(inArray(sanctionsSources.id, added));
          }
        }
      });
    } finally {
      matcherRun.mockRestore();
      await sharedSanctionsMatcherPool.close();
      send.mockRestore();
      probe.kill();
      closeRateLimitStore();
      setSystemTime();
    }
  }, 120_000);
});
