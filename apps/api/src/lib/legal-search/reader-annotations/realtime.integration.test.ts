import { Result } from "better-result";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { ReaderAnnotationVisibility } from "@stll/api-contract/legal-reader-annotations";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  legalListClaims,
  legalListVerificationRuns,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/create";
import { deleteReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/delete";
import type { UpdateAnnotationBody } from "@/api/lib/legal-search/reader-annotations/schema";
import { updateReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/update";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { recordMatterAnnouncements } from "@/api/tests/helpers/matter-announcements";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: the first case boots the migrated schema.
setDefaultTimeout(60_000);

const clock = createTestClock();
const CLAIM_TEXT = "The parties met on 4 March.";

let testDb: TestDatabase;
let announcements: ReturnType<typeof recordMatterAnnouncements>;

beforeAll(async () => {
  testDb = await getTestDb();
  announcements = recordMatterAnnouncements(
    RESOURCE_TYPE.LEGAL_READER_ANNOTATION,
  );
});

afterAll(async () => {
  announcements.stop();
  await releaseTestDb();
});

/** One checked claim of a matter, and its author's writes on it. */
const createClaim = async () => {
  const createdAt = new Date(clock.now());
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const runId = createSafeId<"legalListVerificationRun">();
  const claimId = createSafeId<"legalListClaim">();
  await testDb.insert(user).values({
    id: userId,
    name: "Marta Nováková",
    email: `${userId}@example.test`,
    emailVerified: true,
  });
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Claim review",
    slug: `claim-review-${organizationId}`,
    createdAt,
  });
  await recordNewOrganizationAccessState(testDb, {
    organizationId,
    now: createdAt,
  });
  await testDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "owner",
    createdAt,
  });
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Supply dispute",
    reference: workspaceId,
  });
  await testDb
    .insert(entities)
    .values({ id: entityId, workspaceId, name: "Minutes.docx" });
  await testDb.insert(legalListVerificationRuns).values({
    id: runId,
    organizationId,
    workspaceId,
    entityId,
    fileFieldId: createSafeId<"field">(),
    entityVersionId: createSafeId<"entityVersion">(),
    contentSha256: "a".repeat(64),
    status: "completed",
    evidence: { listId: createSafeId<"legalList">(), facts: [] },
  });
  await testDb.insert(legalListClaims).values({
    id: claimId,
    runId,
    workspaceId,
    position: 0,
    type: "fact",
    framing: "asserted",
    state: "nocover",
    text: CLAIM_TEXT,
    anchor: {
      type: "docx-block",
      blockId: "p1",
      start: 0,
      end: CLAIM_TEXT.length,
    },
  });
  const author = {
    organizationId,
    userId,
    recordAuditEvent: auditRecorderDouble(() => {}),
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(testDb, [workspaceId], organizationId, userId),
    ),
  };
  const reach = { type: "verification-claim", workspaceId } as const;
  return {
    workspaceId,
    comment: async (
      visibility: ReaderAnnotationVisibility,
      requestId: SafeId<"legalReaderAnnotation">,
    ) => {
      const created = await Result.gen(async function* () {
        return yield* createReaderAnnotationHandler({
          ...author,
          body: {
            body: "Check the date.",
            kind: "comment",
            requestId,
            spans: [
              {
                blockAnchorId: "p1",
                startOffset: 0,
                endOffset: CLAIM_TEXT.length,
                quote: CLAIM_TEXT,
                quotePrefix: "",
                quoteSuffix: "",
              },
            ],
            targetId: claimId,
            targetType: "verification-claim",
            visibility,
          },
          placement: {
            type: "verification-claim",
            claimId,
            runId,
            workspaceId,
          },
          replayIdentity: "spans",
        });
      });
      expect(created.isOk()).toBe(true);
    },
    change: async (
      annotationId: SafeId<"legalReaderAnnotation">,
      change: UpdateAnnotationBody,
    ) => {
      const updated = await Result.gen(async function* () {
        return yield* updateReaderAnnotationHandler({
          ...author,
          annotationId,
          change,
          reach,
        });
      });
      expect(updated.isOk()).toBe(true);
    },
    remove: async (annotationId: SafeId<"legalReaderAnnotation">) => {
      const removed = await Result.gen(async function* () {
        return yield* deleteReaderAnnotationHandler({
          ...author,
          annotationId,
          reach,
        });
      });
      expect(removed.isOk()).toBe(true);
    },
  };
};

test("a mark is announced to its matter if colleagues see it before or after the change", async () => {
  const claim = await createClaim();
  const id = createSafeId<"legalReaderAnnotation">();
  const told = async (write: Promise<void>) => {
    await write;
    return await announcements.take();
  };
  const once = [claim.workspaceId];

  expect(await told(claim.comment("private", id))).toEqual([]);
  expect(
    await told(
      claim.change(id, { change: "body", body: "Check the minutes." }),
    ),
  ).toEqual([]);
  expect(
    await told(
      claim.change(id, { change: "visibility", visibility: "shared" }),
    ),
  ).toEqual(once);
  expect(
    await told(claim.change(id, { change: "body", body: "Compare both." })),
  ).toEqual(once);
  expect(
    await told(
      claim.change(id, { change: "visibility", visibility: "private" }),
    ),
  ).toEqual(once);
  expect(await told(claim.remove(id))).toEqual([]);
});

test("a mark made shared is announced once, not when its request is repeated, and again when it goes", async () => {
  const claim = await createClaim();
  const id = createSafeId<"legalReaderAnnotation">();
  await claim.comment("shared", id);
  expect(await announcements.take()).toEqual([claim.workspaceId]);
  await claim.comment("shared", id);
  expect(await announcements.take()).toEqual([]);
  await claim.remove(id);
  expect(await announcements.take()).toEqual([claim.workspaceId]);
});
