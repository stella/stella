import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";

import {
  OUTBOUND_ACTION_REFUSAL_CODE,
  OUTBOUND_ACTION_TTL_MS,
  OUTBOUND_FAILURE_OUTCOME_UNKNOWN,
} from "@stll/api-contract/outbound-action";
import type { OutboundEmailPreview } from "@stll/api-contract/outbound-action";
import { dbClock } from "@stll/test-kit/db";

import type { SafeDb } from "@/api/db/safe-db-types";
import { auditLogs, chatThreads, outboundActions } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createConfirmOutboundActionHandler } from "@/api/handlers/outbound-actions/confirm";
import type { OutboundActionExecutor } from "@/api/handlers/outbound-actions/executors";
import { outboundPreviewHash } from "@/api/handlers/outbound-actions/preview";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
const chatThreadId = createSafeId<"chatThread">();
const EARLIER = new Date("2026-11-02T08:30:00.000Z");

const preview: OutboundEmailPreview = {
  kind: "email.send",
  from: { address: "lawyer@example.test" },
  to: [{ address: "client@example.test" }],
  cc: [],
  bcc: [],
  subject: "Draft agreement",
  bodyText: "Please find the draft attached.",
  attachments: [],
  inReplyTo: null,
};
const previewHash = outboundPreviewHash(preview);

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
  await database.insert(chatThreads).values({
    id: chatThreadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Draft agreement",
  });
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

type PreparedOptions = {
  /** An action that ended without being sent. */
  ended?: "discarded" | "expired";
  /** How long the action stays open, by the database clock. */
  openForMs?: number;
  storedPreview?: OutboundEmailPreview;
};

/** An action waiting for its user's confirm, unless the options end it. */
const prepared = async ({
  ended,
  openForMs = OUTBOUND_ACTION_TTL_MS,
  storedPreview = preview,
}: PreparedOptions = {}) => {
  const encrypted = await encryptContent(
    ids.orgA,
    JSON.stringify(storedPreview),
  );
  const actionId = createSafeId<"outboundAction">();
  await database.insert(outboundActions).values({
    id: actionId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    chatThreadId,
    kind: "email.send",
    status: "pending",
    previewEncrypted: encrypted.ciphertext,
    previewIv: encrypted.iv,
    previewHash,
    // The database clock judges expiry, so it is set from it.
    expiresAt: dbClock.fromNow(openForMs),
    ...(ended === undefined ? {} : { status: ended, completedAt: EARLIER }),
  });
  return actionId;
};

type ActionId = Awaited<ReturnType<typeof prepared>>;

/** What is kept of the action, and the steps its history names. */
const stored = async (actionId: ActionId) => {
  const row =
    (
      await database
        .select({
          status: outboundActions.status,
          providerMessageId: outboundActions.providerMessageId,
          failureCode: outboundActions.failureCode,
        })
        .from(outboundActions)
        .where(eq(outboundActions.id, actionId))
    ).at(0) ?? panic("The action is gone");
  const history = await database
    .select({ metadata: auditLogs.metadata })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.resourceId, actionId),
        eq(auditLogs.action, AUDIT_ACTION.EXECUTE),
      ),
    )
    .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id));
  return {
    ...row,
    history: history.map(({ metadata }) => metadata?.["operation"]),
  };
};

const sends: OutboundActionExecutor = async () =>
  Result.ok({ providerMessageId: "provider-message-1" });
const declines: OutboundActionExecutor = async () =>
  Result.err({ failureCode: "recipient_rejected" });

type ConfirmOptions = {
  executor?: OutboundActionExecutor | undefined;
  hash?: string;
  /** The database is out of reach once the provider has answered. */
  lostAfterSending?: boolean;
};

const confirm = async (
  actionId: ActionId,
  {
    executor = sends,
    hash = previewHash,
    lostAfterSending = false,
  }: ConfirmOptions = {},
) => {
  const executed: unknown[] = [];
  const handler = createConfirmOutboundActionHandler({
    "email.send": async (context) => {
      executed.push(context.preview);
      return await executor(context);
    },
  });
  const connected = asTestRaw<SafeDb>(
    createSafeDb(database, [], ids.orgA, ids.userA1),
  );
  const safeDb: SafeDb = async (run, retry) =>
    lostAfterSending && executed.length > 0
      ? Result.err(new DatabaseError({ message: "Connection lost" }))
      : await connected(run, retry);
  const answer = await handler.handler(
    createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
      scopedDb: NO_DB,
      safeDb,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      params: { actionId },
      body: { previewHash: hash },
      audit: createAuditRecorder({
        organizationId: ids.orgA,
        workspaceId: null,
        userId: ids.userA1,
        request: new Request("https://example.test/confirm"),
        server: null,
      }),
    }),
  );
  return { answer, executed };
};

/** The confirm is refused, sends nothing and leaves the action as it was. */
const refused = async (
  actionId: ActionId,
  expected: object,
  options?: ConfirmOptions,
) => {
  const before = await stored(actionId);
  const { answer, executed } = await confirm(actionId, options);
  expect(answer).toMatchObject(expected);
  expect(executed).toEqual([]);
  expect(await stored(actionId)).toEqual(before);
};

const NOT_CONFIRMABLE = {
  code: 409,
  response: { code: OUTBOUND_ACTION_REFUSAL_CODE.notConfirmable },
};

const SENT = {
  status: "sent",
  providerMessageId: "provider-message-1",
  failureCode: null,
} as const;
const DECLINED = {
  status: "failed",
  providerMessageId: null,
  failureCode: "recipient_rejected",
} as const;

test("a confirm of the exact preview sends it, and a second confirm does not", async () => {
  const actionId = await prepared();
  const { answer, executed } = await confirm(actionId);
  expect(answer).toEqual(SENT);
  expect(executed).toEqual([preview]);
  expect(await stored(actionId)).toEqual({
    ...SENT,
    history: ["confirm", "sent"],
  });
  await refused(actionId, NOT_CONFIRMABLE);
});

test("a provider refusal is stored with its code and not sent again", async () => {
  const actionId = await prepared();
  const { answer } = await confirm(actionId, { executor: declines });
  expect(answer).toEqual(DECLINED);
  expect(await stored(actionId)).toEqual({
    ...DECLINED,
    history: ["confirm", "failed"],
  });
  await refused(actionId, NOT_CONFIRMABLE);
});

test("an interrupted provider call stays sending with an unknown outcome and is not sent again", async () => {
  const actionId = await prepared();
  const unknown = {
    status: "sending",
    providerMessageId: null,
    failureCode: OUTBOUND_FAILURE_OUTCOME_UNKNOWN,
  } as const;
  const { answer, executed } = await confirm(actionId, {
    executor: async () => {
      throw new TypeError("connection reset after the request was sent");
    },
  });
  expect(answer).toEqual(unknown);
  expect(executed).toEqual([preview]);
  expect(await stored(actionId)).toEqual({
    ...unknown,
    history: ["confirm", "sending"],
  });
  await refused(actionId, NOT_CONFIRMABLE);
});

test("the provider's answer is reported even when it cannot be stored, and nothing is sent again", async () => {
  for (const [executor, outcome] of [
    [sends, SENT],
    [declines, DECLINED],
  ] as const) {
    const actionId = await prepared();
    const { answer, executed } = await confirm(actionId, {
      executor,
      lostAfterSending: true,
    });
    expect(answer).toEqual(outcome);
    expect(executed).toEqual([preview]);
    expect(await stored(actionId)).toMatchObject({
      status: "sending",
      history: ["confirm"],
    });
    await refused(actionId, NOT_CONFIRMABLE);
  }
});

test("approval of a different sender, audience, content or reply never dispatches the current draft", async () => {
  const recipient = { address: "colleague@example.test" };
  const reviewedFields = {
    from: recipient,
    to: [recipient],
    cc: [recipient],
    bcc: [recipient],
    subject: "Revised agreement",
    bodyText: "Please review the new draft.",
    attachments: [
      { fileName: "agreement.docx", byteLength: 1024, sha256: "a".repeat(64) },
    ],
    inReplyTo: "<thread@example.test>",
  } satisfies Required<Omit<OutboundEmailPreview, "kind">>;
  const actionId = await prepared();
  for (const [field, value] of Object.entries(reviewedFields)) {
    await refused(actionId, NOT_CONFIRMABLE, {
      hash: outboundPreviewHash({ ...preview, [field]: value }),
    });
  }
});

test("a discarded or expired action is not sent", async () => {
  for (const options of [
    { openForMs: 0 },
    { ended: "discarded" },
    { ended: "expired" },
  ] satisfies PreparedOptions[]) {
    await refused(await prepared(options), NOT_CONFIRMABLE);
  }
});

test("a stored preview that no longer matches its hash is refused", async () => {
  const actionId = await prepared({
    storedPreview: { ...preview, to: [{ address: "someone@example.test" }] },
  });
  await refused(actionId, { code: 500 });
});

test("a kind without a provider cannot be confirmed", async () => {
  const actionId = await prepared();
  const handler = createConfirmOutboundActionHandler({
    "email.send": undefined,
  });
  expect(
    await handler.handler(
      createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
        scopedDb: NO_DB,
        safeDb: createSafeDb(database, [], ids.orgA, ids.userA1),
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
        params: { actionId },
        body: { previewHash },
        audit: async () => panic("A refused confirm recorded an event"),
      }),
    ),
  ).toMatchObject({
    code: 409,
    response: { code: OUTBOUND_ACTION_REFUSAL_CODE.unavailable },
  });
  expect(await stored(actionId)).toMatchObject({ status: "pending" });
});
