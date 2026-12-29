import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql, TransactionRollbackError } from "drizzle-orm";

import { CORRESPONDENCE_COVERINGS_SHOWN } from "@stll/api-contract/correspondence";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import type { SafeDb } from "@/api/db/safe-db";
import {
  correspondence,
  correspondenceAttachments,
  correspondenceCoverings,
  entities,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { toMatterActivityFilters } from "../matter-activity-query";
import { readOverviewActivityPage } from "../read-overview-activity.query";
import getCorrespondence from "./get";
import listCorrespondence from "./list";

type TestTx = Parameters<Parameters<TestDatabase["transaction"]>[0]>[0];
type RecordId = SafeId<"correspondence">;

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  await testDb.execute(
    sql`ALTER TABLE correspondence FORCE ROW LEVEL SECURITY`,
  );
});
afterAll(releaseRlsFixture);

const inRollback = async (work: (tx: TestTx) => Promise<void>) => {
  try {
    await testDb.transaction(async (tx) => {
      await work(tx);
      tx.rollback();
    });
  } catch (error) {
    if (!(error instanceof TransactionRollbackError)) {
      throw error;
    }
  }
};

const mail = ({
  minute,
  original = false,
  bodyText = "",
  workspaceId = ids.wsA2,
}: {
  minute: number;
  original?: boolean;
  bodyText?: string;
  workspaceId?: SafeId<"workspace">;
}) => {
  const id = createSafeId<"correspondence">();
  const address = original ? "author@outside.test" : "member@example.test";
  return {
    id,
    organizationId: ids.orgA,
    workspaceId,
    channel: "email",
    direction: original ? "in" : "out",
    source: "delivery",
    intake: original ? "forwarded_attachment" : "direct",
    authenticatedSenderAddress: "member@example.test",
    originalSignature: original ? { status: "unverified" } : null,
    spf: "pass",
    dkim: "pass",
    dmarc: "pass",
    contentHash: sha256Hex(id),
    dedupKey: sha256Hex(id),
    from: { address, name: null },
    to: [],
    cc: [],
    subject: original ? "Original" : "Fwd: Original",
    receivedAt: new Date(Date.UTC(2026, 8, 26, 12, minute)),
    references: [],
    bodyText,
  } as const satisfies typeof correspondence.$inferInsert;
};

const link = (coveringId: RecordId, originalId: RecordId) => ({
  organizationId: ids.orgA,
  workspaceId: ids.wsA2,
  coveringId,
  originalId,
});

const reader = (tx: TestTx) => {
  const request = new Request("https://api.example.test/correspondence");
  const safeDb = asTestRaw<SafeDb>(
    createSafeDb(markRlsDatabase(tx), [ids.wsA2], ids.orgA, ids.userA1),
  );
  const context = {
    workspaceId: ids.wsA2,
    memberRole: sessionMemberRole("member"),
    user: { id: ids.userA1 },
    request,
    session: { activeOrganizationId: ids.orgA },
    safeDb,
    recordAuditEvent: createAuditRecorder({
      organizationId: ids.orgA,
      workspaceId: ids.wsA2,
      userId: ids.userA1,
      request,
      server: null,
    }),
  };
  return {
    list: async () => {
      const page = await listCorrespondence.handler(
        asTestRaw<Parameters<typeof listCorrespondence.handler>[0]>({
          ...context,
          query: {},
          route:
            "/v1/workspaces/:workspaceId/correspondence" satisfies ApiRoutePath,
        }),
      );
      if ("code" in page) {
        throw new Error(`Expected a list, received ${page.code}`);
      }
      return page.items;
    },
    get: async (correspondenceId: RecordId) => {
      const detail = await getCorrespondence.handler(
        asTestRaw<Parameters<typeof getCorrespondence.handler>[0]>({
          ...context,
          params: { correspondenceId },
          route:
            "/v1/workspaces/:workspaceId/correspondence/:correspondenceId" satisfies ApiRoutePath,
        }),
      );
      if ("code" in detail) {
        throw new Error(`Expected a message, received ${detail.code}`);
      }
      return detail;
    },
    activity: async () =>
      (
        await readOverviewActivityPage({
          readDecisionNames: async () => new Map(),
          cursor: null,
          featureAccessSnapshot: undefined,
          filters: toMatterActivityFilters({}),
          limit: 100,
          organizationId: ids.orgA,
          safeDb,
          userId: ids.userA1,
          workspaceId: ids.wsA2,
        })
      ).unwrap().items,
  };
};

test("what came with an original is listed under it, and by itself once the original is gone", async () => {
  await inRollback(async (tx) => {
    const original = mail({ minute: 0, original: true });
    const second = mail({ minute: 2, bodyText: "Second note" });
    const first = mail({ minute: 1, bodyText: "x".repeat(1000) });
    const unrelated = mail({ minute: 3 });
    await tx
      .insert(correspondence)
      .values([original, second, first, unrelated]);
    await tx
      .insert(correspondenceCoverings)
      .values([link(second.id, original.id), link(first.id, original.id)]);
    const entityId = createSafeId<"entity">();
    await tx.insert(entities).values({
      id: entityId,
      workspaceId: ids.wsA2,
      name: "enclosed.pdf",
      createdBy: ids.userA1,
    });
    await tx.insert(correspondenceAttachments).values({
      id: createSafeId<"correspondenceAttachment">(),
      organizationId: ids.orgA,
      workspaceId: ids.wsA2,
      correspondenceId: first.id,
      entityId,
      ordinal: 0,
      filename: "enclosed.pdf",
      mediaType: "application/pdf",
      byteSize: 10,
      scanVerdict: "clean",
    });
    const read = reader(tx);
    const underOriginal = {
      total: 2,
      items: [
        {
          id: first.id,
          from: first.from,
          receivedAt: first.receivedAt.toISOString(),
          excerpt: "x".repeat(300),
          attachmentCount: 1,
        },
        {
          id: second.id,
          from: second.from,
          receivedAt: second.receivedAt.toISOString(),
          excerpt: "Second note",
          attachmentCount: 0,
        },
      ],
    };
    const none = { total: 0, items: [] };

    expect(
      (await read.list()).map(({ id, coverings }) => ({ id, coverings })),
    ).toEqual([
      { id: unrelated.id, coverings: none },
      { id: original.id, coverings: underOriginal },
    ]);
    expect((await read.get(original.id)).record).toMatchObject({
      coveringOf: null,
      coverings: underOriginal,
    });
    expect(await read.get(first.id)).toMatchObject({
      record: {
        coveringOf: original.id,
        coverings: none,
        bodyText: first.bodyText,
      },
      attachments: [{ filename: "enclosed.pdf" }],
    });

    await tx.delete(correspondence).where(eq(correspondence.id, original.id));
    expect((await read.list()).map(({ id }) => id)).toEqual([
      unrelated.id,
      second.id,
      first.id,
    ]);
    expect(await read.get(first.id)).toMatchObject({
      record: { coveringOf: null, bodyText: first.bodyText },
      attachments: [{ filename: "enclosed.pdf" }],
    });
  });
});

test("an original with many coverings shows the first ones and counts them all", async () => {
  await inRollback(async (tx) => {
    const original = mail({ minute: 0, original: true });
    const sent = Array.from(
      { length: CORRESPONDENCE_COVERINGS_SHOWN + 1 },
      (_, index) => mail({ minute: index + 1 }),
    );
    await tx.insert(correspondence).values([original, ...sent]);
    await tx
      .insert(correspondenceCoverings)
      .values(sent.map(({ id }) => link(id, original.id)));
    const [listed] = await reader(tx).list();
    expect(listed?.coverings.total).toBe(sent.length);
    expect(listed?.coverings.items.map(({ id }) => id)).toEqual(
      sent.slice(0, CORRESPONDENCE_COVERINGS_SHOWN).map(({ id }) => id),
    );
  });
});

test("the matter's activity names the original once, not what came with it", async () => {
  await inRollback(async (tx) => {
    const original = mail({ minute: 0, original: true });
    const sent = [mail({ minute: 1 }), mail({ minute: 2 })];
    const unrelated = mail({ minute: 3 });
    const filed = [original, ...sent, unrelated];
    await tx.insert(correspondence).values(filed);
    await tx
      .insert(correspondenceCoverings)
      .values(sent.map(({ id }) => link(id, original.id)));
    const read = reader(tx);
    const before = new Set((await read.activity()).map(({ id }) => id));
    await createBackgroundAuditRecorder({
      organizationId: ids.orgA,
      workspaceId: ids.wsA2,
      userId: ids.userA1,
      execution: {
        performer: { type: "user", id: ids.userA1 },
        trigger: { type: "direct" },
      },
    })(
      testTransaction(tx),
      filed.map(({ id, subject }) => ({
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CORRESPONDENCE,
        resourceId: id,
        changes: null,
        metadata: { subject },
      })),
    );
    const named = (await read.activity())
      .filter(({ id }) => !before.has(id))
      .map(({ target }) => target);
    expect(named).toHaveLength(2);
    expect(named).toContainEqual(expect.objectContaining({ name: "Original" }));
  });
});

type LinkCase = {
  constraint: string;
  links: (records: {
    sent: RecordId;
    original: RecordId;
    elsewhere: RecordId;
  }) => ReturnType<typeof link>[];
};

test.each<LinkCase>([
  {
    constraint: "correspondence_coverings_distinct_check",
    links: ({ sent }) => [link(sent, sent)],
  },
  {
    constraint: "correspondence_coverings_original_workspace_fk",
    links: ({ sent, elsewhere }) => [link(sent, elsewhere)],
  },
  {
    constraint: "correspondence_coverings_covering_workspace_fk",
    links: ({ original, elsewhere }) => [link(elsewhere, original)],
  },
  {
    constraint: "correspondence_coverings_workspace_organization_fk",
    links: ({ sent, original }) => [
      { ...link(sent, original), organizationId: ids.orgB },
    ],
  },
  {
    constraint: "correspondence_coverings_pkey",
    links: ({ sent, original }) => [link(sent, original), link(sent, original)],
  },
])(
  "the database refuses a link that breaks $constraint",
  async ({ constraint, links }) => {
    const refused = await rejectionOf(
      inRollback(async (tx) => {
        const original = mail({ minute: 0, original: true });
        const sent = mail({ minute: 1 });
        const elsewhere = mail({ minute: 2, workspaceId: ids.wsA1 });
        await tx.insert(correspondence).values([original, sent, elsewhere]);
        await tx.insert(correspondenceCoverings).values(
          links({
            sent: sent.id,
            original: original.id,
            elsewhere: elsewhere.id,
          }),
        );
      }),
    );
    expect(Bun.inspect(refused)).toContain(constraint);
  },
);

test("only who may open the matter reads its links", async () => {
  await inRollback(async (tx) => {
    const original = mail({ minute: 0, original: true });
    const sent = mail({ minute: 1 });
    await tx.insert(correspondence).values([original, sent]);
    await tx.insert(correspondenceCoverings).values(link(sent.id, original.id));
    const linksSeenBy = async (
      workspaceId: SafeId<"workspace">,
      organizationId: SafeId<"organization">,
      userId: SafeId<"user">,
    ) =>
      (
        await createSafeDb(
          markRlsDatabase(tx),
          [workspaceId],
          organizationId,
          userId,
        )(
          async (scoped) =>
            await scoped
              .select({ id: correspondenceCoverings.coveringId })
              .from(correspondenceCoverings)
              .where(eq(correspondenceCoverings.originalId, original.id)),
        )
      ).unwrap();
    expect(await linksSeenBy(ids.wsA2, ids.orgA, ids.userA1)).toEqual([
      { id: sent.id },
    ]);
    expect(await linksSeenBy(ids.wsB1, ids.orgB, ids.userB1)).toEqual([]);
  });
});
