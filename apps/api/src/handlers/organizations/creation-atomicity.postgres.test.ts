import { APIError } from "better-auth/api";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { organization } from "@/api/db/auth-schema";
import { SETTING_USER_ID } from "@/api/db/rls";
import { createOrganizationForAccount, rootDb } from "@/api/db/root";
import {
  accountAuditLogs,
  organizationCreationRequests,
} from "@/api/db/schema";
import { createOrganizationInTransaction } from "@/api/lib/auth/create-organization-in-transaction";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { signInHuman } from "@/api/tests/helpers/human-session";

const auditFor = async (userId: string) =>
  await rootDb.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config(${SETTING_USER_ID}, ${userId}, true)`,
    );
    return await tx
      .select({
        eventType: accountAuditLogs.eventType,
        resourceId: accountAuditLogs.resourceId,
      })
      .from(accountAuditLogs)
      .where(eq(accountAuditLogs.userId, brandPersistedUserId(userId)));
  });

type ReceiptOptions = { userId: SafeId<"user">; idempotencyKey: string };

/** What is remembered of the request, so that repeating it repeats the answer. */
const receiptsOf = async ({ idempotencyKey, userId }: ReceiptOptions) =>
  await rootDb
    .select({ organizationId: organizationCreationRequests.organizationId })
    .from(organizationCreationRequests)
    .where(
      and(
        eq(organizationCreationRequests.userId, userId),
        eq(organizationCreationRequests.key, idempotencyKey),
      ),
    );

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "atomic organization creation (postgres)",
  () => {
    test("a failure after organization insertion rolls back the resource, lifecycle and receipt", async () => {
      const suffix = Bun.randomUUIDv7();
      const browser = await signInHuman(
        `organization-rollback-${suffix}@example.test`,
      );
      const slug = `rollback-${suffix}`;
      const failure = new APIError("INTERNAL_SERVER_ERROR", {
        message: "Injected after organization insertion",
      });
      const result = await createOrganizationForAccount(
        {
          userId: brandPersistedUserId(browser.userId),
          name: "Rolled back organization",
          slug,
          evaluation: "none",
          idempotencyKey: suffix,
        },
        {
          createOrganization: async (input) => {
            const inserted = await createOrganizationInTransaction(input);
            expect(inserted.slug).toBe(slug);
            const visible = await input.transaction
              .select({ id: organization.id })
              .from(organization)
              .where(eq(organization.slug, slug));
            expect(visible).toEqual([{ id: inserted.id }]);
            throw failure;
          },
        },
      );
      if (result.isOk() || !HandlerError.is(result.error)) {
        panic("The failed creation must be reported");
      }
      expect(result.error).toMatchObject({
        status: 500,
        message: "Organization creation could not be completed.",
      });
      expect(result.error.cause).toBe(failure);
      expect(
        await rootDb
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.slug, slug)),
      ).toEqual([]);
      expect(await auditFor(browser.userId)).toEqual([]);
      expect(
        await receiptsOf({
          userId: brandPersistedUserId(browser.userId),
          idempotencyKey: suffix,
        }),
      ).toEqual([]);
    });

    test.each([
      { found: "by the check", takenDuringInsert: false },
      { found: "only by the insert", takenDuringInsert: true },
    ])(
      "an automatic address found taken $found is replaced by another",
      async ({ takenDuringInsert }) => {
        const suffix = Bun.randomUUIDv7();
        const browser = await signInHuman(
          `organization-address-${suffix}@example.test`,
        );
        const tried: string[] = [];
        const created = await createOrganizationForAccount(
          {
            userId: brandPersistedUserId(browser.userId),
            name: "Example firm",
            evaluation: "none",
            idempotencyKey: null,
          },
          {
            createOrganization: async (input) => {
              tried.push(input.body.slug);
              if (tried.length > 1) {
                return await createOrganizationInTransaction(input);
              }
              // Held as a result: the refusal can arrive before it is awaited.
              const attempt = async () =>
                await Result.tryPromise({
                  try: async () => await createOrganizationInTransaction(input),
                  catch: (cause) =>
                    cause instanceof Error
                      ? cause
                      : panic("The creation failed without an error", cause),
                });
              const attempts: ReturnType<typeof attempt>[] = [];
              try {
                // Another firm takes the address in its own session.
                await rootDb.transaction(async (holder) => {
                  await holder.insert(organization).values({
                    id: mintAuthProviderId<"organization">(),
                    name: "Another firm",
                    slug: input.body.slug,
                    createdAt: new Date("2026-10-30T12:00:00Z"),
                  });
                  if (!takenDuringInsert) {
                    return;
                  }
                  // The check cannot see it yet; the insert has to wait for it.
                  attempts.push(attempt());
                  await waitForExternalState({
                    description: "the insert waits for the other firm's",
                    read: async () =>
                      (await countHeldLockWaiters(
                        async (text) => await holder.execute(sql.raw(text)),
                      )) > 0,
                  });
                });
              } finally {
                // It ends with the holder, also when the wait above failed.
                await Promise.all(attempts);
              }
              const outcome = await (attempts.at(0) ?? attempt());
              return outcome.isOk()
                ? outcome.value
                : await Promise.reject(outcome.error);
            },
          },
        );

        if (created.isErr()) {
          panic("Another address must be tried", created.error);
        }
        const { organizationId, slug } = created.value;
        expect(slug).toMatch(/^org-[a-z2-7]{10}$/u);
        expect(tried).toEqual([expect.any(String), slug]);
        expect(tried[0]).not.toBe(slug);
        expect(
          await rootDb
            .select({ slug: organization.slug })
            .from(organization)
            .where(
              eq(organization.id, brandPersistedOrganizationId(organizationId)),
            ),
        ).toEqual([{ slug }]);
        expect(await auditFor(browser.userId)).toEqual([
          { eventType: "organization.created", resourceId: organizationId },
        ]);
      },
    );

    test("a creation refused for the account leaves no receipt, so the same request can succeed later", async () => {
      const suffix = Bun.randomUUIDv7();
      const browser = await signInHuman(
        `organization-refused-${suffix}@example.test`,
      );
      const request = {
        userId: brandPersistedUserId(browser.userId),
        name: "Example firm",
        slug: `refused-${suffix}`,
        evaluation: "none" as const,
        idempotencyKey: suffix,
      };

      const refused = await createOrganizationForAccount(request, {
        createOrganization: async (input) => {
          await createOrganizationInTransaction(input);
          throw new APIError("FORBIDDEN", {
            message: "Creation is unavailable",
          });
        },
      });
      if (refused.isOk()) {
        panic("The refusal must reach the caller");
      }
      expect(refused.error).toMatchObject({
        status: 403,
        code: "account_access_unavailable",
      });
      expect(await receiptsOf(request)).toEqual([]);
      expect(await auditFor(browser.userId)).toEqual([]);

      const created = await createOrganizationForAccount(request, {
        createOrganization: createOrganizationInTransaction,
      });
      if (created.isErr()) {
        panic("The repeated request must succeed", created.error);
      }
      expect(created.value.slug).toBe(request.slug);
      expect(await receiptsOf(request)).toEqual([
        { organizationId: created.value.organizationId },
      ]);
    });

    test("successful creation commits its organization and account audit together", async () => {
      const suffix = Bun.randomUUIDv7();
      const browser = await signInHuman(
        `organization-commit-${suffix}@example.test`,
      );
      const result = await createOrganizationForAccount(
        {
          userId: brandPersistedUserId(browser.userId),
          name: "Committed organization",
          slug: `commit-${suffix}`,
          evaluation: "none",
          idempotencyKey: suffix,
        },
        { createOrganization: createOrganizationInTransaction },
      );
      if (result.isErr()) {
        panic("Successful fixture must create an organization", result.error);
      }
      expect(
        await rootDb
          .select({ id: organization.id })
          .from(organization)
          .where(
            eq(
              organization.id,
              brandPersistedOrganizationId(result.value.organizationId),
            ),
          ),
      ).toEqual([{ id: result.value.organizationId }]);
      expect(await auditFor(browser.userId)).toEqual([
        {
          eventType: "organization.created",
          resourceId: result.value.organizationId,
        },
      ]);
    });
  },
);
