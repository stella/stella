import { setSystemTime } from "bun:test";
import * as v from "valibot";

import { dbClock } from "@stll/test-kit/db";

import { invoiceSends } from "@/api/db/schema";
import listSends from "@/api/handlers/invoices/sends/list";
import revokeSend from "@/api/handlers/invoices/sends/revoke";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  revokeSend,
  "a revoked invoice link stops working at its first revocation while the client's other link stays open, and another firm cannot revoke it",
  async (verify, fixture) => {
    const { request, eventsAbout, people, ids, testDb } =
      await billingActors(fixture);
    const send = (recipient: string) => ({
      id: createSafeId<"invoiceSend">(),
      recipients: [recipient],
    });
    const target = send("ucetni@example.test");
    const other = send("reditel@example.test");
    await testDb.insert(invoiceSends).values(
      [target, other].map((row) => ({
        ...row,
        organizationId: people.owner.organizationId,
        invoiceId: ids.invoiceA1,
        sentByUserId: people.owner.userId,
        language: "cs" as const,
        replyTo: "fakturace@example.test",
        tokenHash: row.id.replaceAll("-", "").padEnd(64, "0"),
        deliveryStatus: "pending" as const,
        expiresAt: dbClock.fromNow(86_400_000),
      })),
    );
    await testDb.update(invoiceSends).set({ deliveryStatus: "delivered" });
    const input = (by: keyof typeof people) => {
      const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
      return request(revokeSend, {
        by,
        matter,
        method: "POST",
        route: "/v1/invoices/:workspaceId/:invoiceId/sends/:sendId/revoke",
        params: {
          workspaceId: matter,
          invoiceId: ids.invoiceA1,
          sendId: target.id,
        },
      });
    };
    const read = async () => {
      const { items } = await shownBy(
        listSends,
        v.object({
          items: v.array(
            v.object({
              id: v.string(),
              linkStatus: v.string(),
              revokedAt: v.nullable(v.string()),
            }),
          ),
        }),
        request(listSends, {
          by: "owner",
          matter: ids.wsA1,
          method: "GET",
          route: "/v1/invoices/:workspaceId/:invoiceId/sends",
          params: { workspaceId: ids.wsA1, invoiceId: ids.invoiceA1 },
          query: {},
        }),
      );
      return {
        links: new Set(items),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.INVOICE),
      };
    };
    const open = (id: typeof target.id) => ({
      id,
      linkStatus: "active",
      revokedAt: null,
    });
    const revokedAt = "2026-12-01T09:00:00.000Z";
    // The second attempt comes a day later and must keep the first time.
    const attempts = [revokedAt, "2026-12-02T09:00:00.000Z"].values();
    setSystemTime(new Date(revokedAt));
    try {
      await expectRefusals(revokeSend, read, [
        { input: input("intern"), refusal: FORBIDDEN },
      ]);
      await verify({
        read,
        before: {
          links: new Set([open(target.id), open(other.id)]),
          events: new Set(),
        },
        refused: input("stranger"),
        refusal: {
          code: 404,
          response: { code: "not_found", message: "Invoice send not found" },
        },
        retry: () => {
          setSystemTime(new Date(attempts.next().value ?? revokedAt));
          return input("owner");
        },
        replay: "same-success",
        success: { id: target.id, revokedAt },
        after: {
          links: new Set([
            { id: target.id, linkStatus: "revoked", revokedAt },
            open(other.id),
          ]),
          events: new Set([
            {
              userId: people.owner.userId,
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
              resourceId: ids.invoiceA1,
            },
          ]),
        },
      });
    } finally {
      setSystemTime();
    }
  },
);
