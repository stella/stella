import { describe, expect, test } from "bun:test";

import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { auditedPresignDownload } from "@/api/lib/audited-download";
import {
  getContentDeliveryReceiptError,
  markContentDeliveryIntent,
  runWithContentDeliveryScope,
} from "@/api/lib/files/content-delivery";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const DELIVERY_ERROR = "Could not complete content delivery.";
const FIXTURE_LINK = {
  url: "https://example.test/fixture",
  expiresAt: Temporal.Instant.from("2031-04-02T08:15:00Z"),
};

describe("signed content delivery", () => {
  test("a document's file is signed only under its version lock", () => {
    const grant = {
      readSessionAuthority: async () => null,
      userId: null,
      source: { kind: "request", sessionId: "fixture-session" },
      tx: asTestRaw<Transaction>({}),
      recordAuditEvent: async () => undefined,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      resourceId: "fixture-entity",
      s3Key: "fixture-key",
      expiresInSeconds: 60,
    } as const;
    // @ts-expect-error a bare transaction cannot sign a link to a version's file; only lockLiveVersionField yields the lock
    const unlocked: Parameters<typeof auditedPresignDownload>[0] = grant;
    expect(unlocked.resourceType).toBe(AUDIT_RESOURCE_TYPE.ENTITY);
  });

  test.each([
    { fileName: undefined, action: AUDIT_ACTION.ACCESS },
    { fileName: "fixture.pdf", action: AUDIT_ACTION.DOWNLOAD },
  ])("a completed $action row permits a URL", async ({ fileName, action }) => {
    const events: (AuditEvent | AuditEvent[])[] = [];
    const signedSourceSessionIds: (string | null)[] = [];
    const url = await runWithContentDeliveryScope(
      { type: "audited" },
      async () => {
        const result = await auditedPresignDownload({
          readSessionAuthority: async () => null,
          userId: null,
          source: { kind: "request", sessionId: "fixture-session" },
          tx: asTestRaw<Transaction>({}),
          recordAuditEvent: async (_tx, event) => {
            events.push(event);
          },
          resourceType: AUDIT_RESOURCE_TYPE.USER_FILE,
          resourceId: "fixture-user-file",
          s3Key: "fixture-key",
          expiresInSeconds: 60,
          ...(fileName === undefined ? {} : { fileName }),
          signDownload: async (_key, options) => {
            if (options.source.kind === "request") {
              signedSourceSessionIds.push(options.source.sessionId);
            }
            markContentDeliveryIntent();
            return FIXTURE_LINK;
          },
        });
        expect(getContentDeliveryReceiptError()).toBeUndefined();
        return result;
      },
    );
    expect(url).toBe("https://example.test/fixture");
    expect(signedSourceSessionIds).toEqual(["fixture-session"]);
    expect(events).toHaveLength(1);
    expect(events.at(0)).toMatchObject({
      action,
      resourceId: "fixture-user-file",
    });
  });

  test("a failed audit writes no receipt and issues no signed URL", async () => {
    const failure = new Error("fixture audit unavailable");
    let signingCalls = 0;
    await runWithContentDeliveryScope({ type: "audited" }, async () => {
      markContentDeliveryIntent();
      const result = await auditedPresignDownload({
        readSessionAuthority: async () => null,
        userId: null,
        source: { kind: "request", sessionId: "fixture-session" },
        tx: asTestRaw<Transaction>({}),
        recordAuditEvent: async () => await Promise.reject(failure),
        resourceType: AUDIT_RESOURCE_TYPE.USER_FILE,
        resourceId: "fixture-user-file",
        s3Key: "fixture-key",
        expiresInSeconds: 60,
        signDownload: async () => {
          signingCalls += 1;
          return FIXTURE_LINK;
        },
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(result).toBe(failure);
      expect(getContentDeliveryReceiptError()).toMatchObject({
        message: DELIVERY_ERROR,
      });
    });
    expect(signingCalls).toBe(0);
  });

  test("a pending audit produces a receipt only after its awaited insert succeeds", async () => {
    const insert = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    let signingCalls = 0;
    await runWithContentDeliveryScope({ type: "audited" }, async () => {
      markContentDeliveryIntent();
      const delivery = auditedPresignDownload({
        readSessionAuthority: async () => null,
        userId: null,
        source: { kind: "request", sessionId: "fixture-session" },
        tx: asTestRaw<Transaction>({}),
        recordAuditEvent: async () => {
          started.resolve(undefined);
          await insert.promise;
        },
        resourceType: AUDIT_RESOURCE_TYPE.USER_FILE,
        resourceId: "fixture-user-file",
        s3Key: "fixture-key",
        expiresInSeconds: 60,
        signDownload: async () => {
          signingCalls += 1;
          return FIXTURE_LINK;
        },
      });
      await started.promise;
      expect(signingCalls).toBe(0);
      expect(getContentDeliveryReceiptError()).toMatchObject({
        message: DELIVERY_ERROR,
      });
      insert.resolve(undefined);
      expect(await delivery).toBe("https://example.test/fixture");
      expect(getContentDeliveryReceiptError()).toBeUndefined();
      expect(signingCalls).toBe(1);
    });
  });
});
