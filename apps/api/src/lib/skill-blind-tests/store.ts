import { panic, Result } from "better-result";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  not,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import {
  SKILL_BLIND_TEST_ACTIVE_STATUSES,
  SKILL_BLIND_TEST_LIMITS,
  SKILL_BLIND_TEST_RETENTION_DAYS,
  skillBlindTestComparisonSchema,
  skillBlindTestPointSchema,
} from "@stll/api-contract/skill-blind-test";
import type {
  SkillBlindTestComparison,
  SkillBlindTestContamination,
  SkillBlindTestDecision,
  SkillBlindTestDecisionChange,
  SkillBlindTestErrorCode,
  SkillBlindTestPoint,
} from "@stll/api-contract/skill-blind-test";
import { blindTestDecisionKey } from "@stll/api-contract/skill-blind-test-score";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { skillBlindTests, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { decryptContent, encryptContent } from "@/api/lib/content-encryption";
import { readCapped } from "@/api/lib/db/read-bounded";
import { transition } from "@/api/lib/db/transitions";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import { STANDARD_DOCUMENT_RUN_LIMITS } from "@/api/lib/queue/document-run-queue";
import {
  BLIND_TEST_PROMPT_VERSION,
  BLIND_TEST_TOKEN_CEILING,
  storedAnswerSchema,
  storedOutcomeSchema,
  storedPacketSchema,
} from "@/api/lib/skill-blind-tests/contract";
import type {
  StoredAnswer,
  StoredOutcome,
  StoredPacket,
} from "@/api/lib/skill-blind-tests/contract";
import {
  matterRefusals,
  requireRefusal,
} from "@/api/lib/skill-blind-tests/eligibility";
import { SKILL_BLIND_TEST_TRANSITIONS } from "@/api/lib/skill-blind-tests/transitions";
import type { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import {
  requireNoHold,
  shareLegalHoldFences,
  skillBlindTestHeld,
} from "@/api/lib/workspaces/legal-holds/holds";

/**
 * The one owner of `skill_blind_tests`. Every read names the columns it needs:
 * a step that answers never reads the outcome, so the outcome cannot reach its
 * model request by a later change to that step.
 */

export type BlindTestOwner = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};
export type BlindTestKey = BlindTestOwner & {
  id: SafeId<"skillBlindTest">;
};

const ownBlindTest = ({ id, organizationId, userId }: BlindTestKey) =>
  and(
    eq(skillBlindTests.id, id),
    eq(skillBlindTests.organizationId, organizationId),
    eq(skillBlindTests.userId, userId),
  );

type Encrypted = { ciphertext: Buffer; iv: Buffer };

const seal = async (
  organizationId: SafeId<"organization">,
  value: unknown,
): Promise<Encrypted> =>
  await encryptContent(organizationId, JSON.stringify(value));

const open = async (
  organizationId: SafeId<"organization">,
  ciphertext: Buffer | null,
  iv: Buffer | null,
): Promise<unknown> =>
  ciphertext === null || iv === null
    ? null
    : JSON.parse(await decryptContent(organizationId, ciphertext, iv));

/** The stored steps and the shape each is sealed with. */
export type StepValue = {
  packet: StoredPacket;
  outcome: StoredOutcome;
  points: SkillBlindTestPoint[];
  skillAnswer: StoredAnswer;
  plainAnswer: StoredAnswer;
  comparison: SkillBlindTestComparison;
};
export type BlindTestStep = keyof StepValue;

const STEP_SCHEMAS: {
  readonly [Step in BlindTestStep]: v.GenericSchema<unknown, StepValue[Step]>;
} = {
  packet: storedPacketSchema,
  outcome: storedOutcomeSchema,
  points: v.array(skillBlindTestPointSchema),
  skillAnswer: storedAnswerSchema,
  plainAnswer: storedAnswerSchema,
  comparison: skillBlindTestComparisonSchema,
};

const STEP_COLUMNS = {
  packet: {
    ciphertext: skillBlindTests.packetCiphertext,
    iv: skillBlindTests.packetIv,
  },
  outcome: {
    ciphertext: skillBlindTests.outcomeCiphertext,
    iv: skillBlindTests.outcomeIv,
  },
  points: {
    ciphertext: skillBlindTests.pointsCiphertext,
    iv: skillBlindTests.pointsIv,
  },
  skillAnswer: {
    ciphertext: skillBlindTests.skillAnswerCiphertext,
    iv: skillBlindTests.skillAnswerIv,
  },
  plainAnswer: {
    ciphertext: skillBlindTests.plainAnswerCiphertext,
    iv: skillBlindTests.plainAnswerIv,
  },
  comparison: {
    ciphertext: skillBlindTests.comparisonCiphertext,
    iv: skillBlindTests.comparisonIv,
  },
} as const satisfies Record<BlindTestStep, unknown>;

const openStep = async <Step extends BlindTestStep>(
  organizationId: SafeId<"organization">,
  step: Step,
  { ciphertext, iv }: { ciphertext: Buffer | null; iv: Buffer | null },
): Promise<StepValue[Step] | null> => {
  const value = await open(organizationId, ciphertext, iv);
  return value === null ? null : v.parse(STEP_SCHEMAS[step], value);
};

/** One step's value, or null while the test has not reached it. */
export const readBlindTestStep = async <Step extends BlindTestStep>(
  tx: Transaction,
  key: BlindTestKey,
  step: Step,
): Promise<StepValue[Step] | null> => {
  const row = (
    await tx
      .select(STEP_COLUMNS[step])
      .from(skillBlindTests)
      .where(ownBlindTest(key))
      .limit(1)
  ).at(0);
  return row === undefined
    ? null
    : await openStep(key.organizationId, step, row);
};

export type NewBlindTest = BlindTestKey & {
  workspaceId: SafeId<"workspace">;
  skillId: SafeId<"agentSkill">;
  skillContentHash: string;
  contaminations: SkillBlindTestContamination[];
  modelRef: string;
  confirmedUnits: number;
  packet: StoredPacket;
  outcome: StoredOutcome;
};

/** False while another test of the organization is running. */
export const insertBlindTest = async (
  tx: Transaction,
  { outcome, packet, ...test }: NewBlindTest,
  recordAuditEvent: AuditRecorder,
): Promise<boolean> => {
  const [sealedPacket, sealedOutcome] = await Promise.all([
    seal(test.organizationId, packet),
    seal(test.organizationId, outcome),
  ]);
  const now = Temporal.Now.instant().epochMilliseconds;
  const inserted = await tx
    .insert(skillBlindTests)
    .values({
      ...test,
      status: "queued",
      promptVersion: BLIND_TEST_PROMPT_VERSION,
      documentCount: packet.documents.length,
      packetCiphertext: sealedPacket.ciphertext,
      packetIv: sealedPacket.iv,
      outcomeCiphertext: sealedOutcome.ciphertext,
      outcomeIv: sealedOutcome.iv,
      expiresAt: new Date(now + SKILL_BLIND_TEST_RETENTION_DAYS * DAY_IN_MS),
    })
    .onConflictDoNothing()
    .returning({ id: skillBlindTests.id });
  if (inserted.length === 0) {
    return false;
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.EXECUTE,
    resourceType: AUDIT_RESOURCE_TYPE.SKILL_BLIND_TEST,
    resourceId: test.id,
    workspaceId: test.workspaceId,
    metadata: {
      skillId: test.skillId,
      skillContentHash: test.skillContentHash,
      outcomeVersionId: outcome.entityVersionId,
      documentVersionIds: packet.documents.map(
        ({ entityVersionId }) => entityVersionId,
      ),
      contaminations: test.contaminations,
    },
  });
  return true;
};

const SUMMARY = {
  id: skillBlindTests.id,
  skillId: skillBlindTests.skillId,
  workspaceId: skillBlindTests.workspaceId,
  /** Null once the author can no longer open the matter. */
  workspaceName: workspaces.name,
  skillContentHash: skillBlindTests.skillContentHash,
  status: skillBlindTests.status,
  errorCode: skillBlindTests.errorCode,
  contaminations: skillBlindTests.contaminations,
  documentCount: skillBlindTests.documentCount,
  createdAt: skillBlindTests.createdAt,
  finishedAt: skillBlindTests.finishedAt,
  expiresAt: skillBlindTests.expiresAt,
} as const;

const MATTER_OF_TEST = and(
  eq(workspaces.id, skillBlindTests.workspaceId),
  eq(workspaces.organizationId, skillBlindTests.organizationId),
);

/** The newest tests, and whether the skill has more of them. */
export const listSkillBlindTests = async (
  tx: Transaction,
  {
    organizationId,
    skillId,
    userId,
  }: BlindTestOwner & { skillId: SafeId<"agentSkill"> },
) => {
  const read = await readCapped(
    tx
      .select({
        ...SUMMARY,
        decisions: skillBlindTests.decisions,
        comparison: STEP_COLUMNS.comparison,
      })
      .from(skillBlindTests)
      .leftJoin(workspaces, MATTER_OF_TEST)
      .where(
        and(
          eq(skillBlindTests.skillId, skillId),
          eq(skillBlindTests.organizationId, organizationId),
          eq(skillBlindTests.userId, userId),
        ),
      )
      .orderBy(desc(skillBlindTests.id)),
    SKILL_BLIND_TEST_LIMITS.listed,
  );
  const rows = read.type === "complete" ? read.rows : read.shown;
  const refusals = await matterRefusals(tx, {
    organizationId,
    userId,
    workspaceIds: rows.map((row) => row.workspaceId),
  });
  const tests = await Promise.all(
    rows.map(async ({ comparison, ...row }) => ({
      ...row,
      comparison:
        row.status === "completed" &&
        requireRefusal(refusals, row.workspaceId) === null
          ? await openStep(organizationId, "comparison", comparison)
          : null,
    })),
  );
  return { tests, truncated: read.type === "partial" };
};

const HAS_STEP = {
  points: sql<boolean>`${skillBlindTests.pointsCiphertext} IS NOT NULL`,
  skillAnswer: sql<boolean>`${skillBlindTests.skillAnswerCiphertext} IS NOT NULL`,
  plainAnswer: sql<boolean>`${skillBlindTests.plainAnswerCiphertext} IS NOT NULL`,
  comparison: sql<boolean>`${skillBlindTests.comparisonCiphertext} IS NOT NULL`,
} as const;

/**
 * Whether a run still holds the test. A run ends within its time budget, so a
 * token older than a stuck run belongs to a worker that is gone.
 */
const IS_HELD_BY_RUN = sql<boolean>`${skillBlindTests.runToken} IS NOT NULL AND ${skillBlindTests.startedAt} > now() - make_interval(secs => ${STANDARD_DOCUMENT_RUN_LIMITS.stuckRunningMs / 1000})`;

/** Where a test stands, without any text of the matter. */
export const readBlindTestState = async (tx: Transaction, key: BlindTestKey) =>
  (
    await tx
      .select({
        ...SUMMARY,
        confirmedUnits: skillBlindTests.confirmedUnits,
        decisions: skillBlindTests.decisions,
        modelRef: skillBlindTests.modelRef,
        pointsConfirmedAt: skillBlindTests.pointsConfirmedAt,
        isHeldByRun: IS_HELD_BY_RUN,
        hasPoints: HAS_STEP.points,
        hasSkillAnswer: HAS_STEP.skillAnswer,
        hasPlainAnswer: HAS_STEP.plainAnswer,
        hasComparison: HAS_STEP.comparison,
      })
      .from(skillBlindTests)
      .leftJoin(workspaces, MATTER_OF_TEST)
      .where(ownBlindTest(key))
      .limit(1)
  ).at(0) ?? null;
export type BlindTestState = NonNullable<
  Awaited<ReturnType<typeof readBlindTestState>>
>;

type WorkerKey = BlindTestKey & { workspaceId: SafeId<"workspace"> };

const workerAudit =
  (
    key: WorkerKey,
    metadata: Record<string, unknown>,
  ): ((tx: Parameters<AuditRecorder>[0]) => Promise<void>) =>
  async (tx) => {
    const record = createBackgroundAuditRecorder({
      organizationId: key.organizationId,
      workspaceId: key.workspaceId,
      userId: key.userId,
      execution: {
        performer: {
          type: "service",
          id: "skill-blind-test-worker",
          name: null,
        },
        trigger: { type: "system", source: "skill-blind-test" },
        runId: key.id,
      },
    });
    await record(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.SKILL_BLIND_TEST,
      resourceId: key.id,
      metadata,
    });
  };

/** A test as the one run that holds it writes to it. */
export type HeldBlindTestKey = WorkerKey & { runToken: string };

const heldBlindTest = (key: HeldBlindTestKey) =>
  and(ownBlindTest(key), eq(skillBlindTests.runToken, key.runToken));

/** `queued -> running` under a new run token; null for a second delivery of
 *  the same job. */
export const claimBlindTest = async (
  tx: Transaction,
  key: WorkerKey,
): Promise<string | null> => {
  const runToken = Bun.randomUUIDv7();
  const changed = await transition({
    tx,
    spec: SKILL_BLIND_TEST_TRANSITIONS,
    id: key.id,
    options: {
      from: ["queued"],
      to: "running",
      set: { runToken, startedAt: new Date(), updatedAt: new Date() },
    },
    recordTransitionAuditEvent: workerAudit(key, { status: "running" }),
  });
  return changed.type === "transitioned" ? runToken : null;
};

/** The run is over: a stopped or failed test may be run again. */
export const releaseBlindTest = async (
  tx: Transaction,
  key: HeldBlindTestKey,
): Promise<void> => {
  // audit: skip — the end of a run whose outcome is audited.
  await tx
    .update(skillBlindTests)
    .set({ runToken: null })
    .where(heldBlindTest(key));
};

/** What a paid model call returned, and the step it finishes. */
export type PaidStep =
  | { step: "points"; value: SkillBlindTestPoint[] }
  | { step: "skillAnswer"; value: StoredAnswer; modelRef: string }
  | { step: "plainAnswer"; value: StoredAnswer }
  | { step: "comparison"; value: SkillBlindTestComparison };

/**
 * What a paid call returned, kept while its run holds the test: also when the
 * author stopped the test meanwhile. False once the run holds it no more.
 */
export const savePaidStep = async (
  tx: Transaction,
  key: HeldBlindTestKey,
  paid: PaidStep,
): Promise<boolean> => {
  const { ciphertext, iv } = await seal(key.organizationId, paid.value);
  // audit: skip — a step of a run audited at its start and its end.
  const saved = await tx
    .update(skillBlindTests)
    .set({
      ...(paid.step === "points" && {
        pointsCiphertext: ciphertext,
        pointsIv: iv,
      }),
      ...(paid.step === "skillAnswer" && {
        skillAnswerCiphertext: ciphertext,
        skillAnswerIv: iv,
        modelRef: paid.modelRef,
      }),
      ...(paid.step === "plainAnswer" && {
        plainAnswerCiphertext: ciphertext,
        plainAnswerIv: iv,
      }),
      ...(paid.step === "comparison" && {
        comparisonCiphertext: ciphertext,
        comparisonIv: iv,
      }),
      updatedAt: new Date(),
    })
    .where(
      and(
        heldBlindTest(key),
        // The author's confirmed points are never written over, and nothing
        // is answered before them.
        paid.step === "points"
          ? isNull(skillBlindTests.pointsConfirmedAt)
          : isNotNull(skillBlindTests.pointsConfirmedAt),
      ),
    )
    .returning({ id: skillBlindTests.id });
  return saved.length > 0;
};

/** Sets tokens aside for one call before it is made; false when the test's
 *  ceiling has no room for it. */
export const reserveBlindTestTokens = async (
  tx: Transaction,
  key: HeldBlindTestKey,
  tokens: number,
): Promise<boolean> => {
  // audit: skip — the run's own token counter.
  const reserved = await tx
    .update(skillBlindTests)
    .set({
      reservedTokens: sql`${skillBlindTests.reservedTokens} + ${tokens}::int`,
    })
    .where(
      and(
        heldBlindTest(key),
        lte(
          skillBlindTests.reservedTokens,
          Math.floor(BLIND_TEST_TOKEN_CEILING - tokens),
        ),
      ),
    )
    .returning({ id: skillBlindTests.id });
  return reserved.length > 0;
};

/** Puts what a call used in the place of what was set aside for it. */
export const settleBlindTestTokens = async (
  tx: Transaction,
  key: HeldBlindTestKey,
  { reserved, used }: { reserved: number; used: number },
): Promise<void> => {
  // audit: skip — the run's own token counter.
  await tx
    .update(skillBlindTests)
    .set({
      reservedTokens: sql`greatest(0, ${skillBlindTests.reservedTokens} + ${used - reserved}::int)`,
    })
    .where(heldBlindTest(key));
};

/** Hands the stored points to the author to confirm. */
export const offerBlindTestPoints = async (
  tx: Transaction,
  key: WorkerKey,
  pointCount: number,
): Promise<boolean> => {
  const changed = await transition({
    tx,
    spec: SKILL_BLIND_TEST_TRANSITIONS,
    id: key.id,
    options: {
      from: ["running"],
      to: "awaiting_points",
      set: { runToken: null, updatedAt: new Date() },
    },
    recordTransitionAuditEvent: workerAudit(key, {
      status: "awaiting_points",
      pointCount,
    }),
  });
  return changed.type === "transitioned";
};

/** The stored comparison is the test's result. */
export const completeBlindTest = async (
  tx: Transaction,
  key: WorkerKey,
  pointCount: number,
): Promise<boolean> => {
  const changed = await transition({
    tx,
    spec: SKILL_BLIND_TEST_TRANSITIONS,
    id: key.id,
    options: {
      from: ["running"],
      to: "completed",
      set: {
        runToken: null,
        finishedAt: new Date(),
        updatedAt: new Date(),
      },
    },
    recordTransitionAuditEvent: workerAudit(key, {
      status: "completed",
      pointCount,
    }),
  });
  return changed.type === "transitioned";
};

type ActiveStatus = (typeof SKILL_BLIND_TEST_ACTIVE_STATUSES)[number];

export const failBlindTest = async (
  tx: Transaction,
  key: WorkerKey,
  errorCode: SkillBlindTestErrorCode,
  from: readonly [
    ActiveStatus,
    ...ActiveStatus[],
  ] = SKILL_BLIND_TEST_ACTIVE_STATUSES,
): Promise<boolean> => {
  const changed = await transition({
    tx,
    spec: SKILL_BLIND_TEST_TRANSITIONS,
    id: key.id,
    options: {
      from,
      to: "failed",
      set: { errorCode, finishedAt: new Date(), updatedAt: new Date() },
    },
    recordTransitionAuditEvent: workerAudit(key, {
      status: "failed",
      errorCode,
    }),
  });
  return changed.type === "transitioned";
};

/** Fails a test whose queue gave no answer. False only when a worker has taken
 *  it all the same and works on it or has got through its part. */
export const failUnqueuedBlindTest = async (
  tx: Transaction,
  key: WorkerKey,
): Promise<boolean> => {
  if (await failBlindTest(tx, key, "enqueue_failed", ["queued"])) {
    return true;
  }
  const taken = await tx.$count(
    skillBlindTests,
    and(
      ownBlindTest(key),
      inArray(skillBlindTests.status, [
        "running",
        "awaiting_points",
        "completed",
      ]),
    ),
  );
  return taken === 0;
};

/** Ends, as the owner, an active test whose author can no longer open it. */
export const stopUnreachableBlindTest = async (
  tx: Transaction,
  key: WorkerKey,
): Promise<boolean> => {
  const changed = await transition({
    tx,
    spec: SKILL_BLIND_TEST_TRANSITIONS,
    id: key.id,
    options: {
      from: SKILL_BLIND_TEST_ACTIVE_STATUSES,
      to: "stopped",
      set: { finishedAt: new Date(), updatedAt: new Date() },
    },
    recordTransitionAuditEvent: workerAudit(key, { status: "stopped" }),
  });
  return changed.type === "transitioned";
};

const requestAudit =
  (
    key: BlindTestKey,
    metadata: Record<string, unknown>,
    recordAuditEvent: AuditRecorder,
  ): ((tx: Transaction) => Promise<void>) =>
  async (tx) => {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.SKILL_BLIND_TEST,
      resourceId: key.id,
      metadata,
    });
  };

const ACTIVE_SLOT_INDEX = "skill_blind_tests_active_uidx";

/**
 * Whether a write failed because the organization already runs a test. The slot
 * is a unique index over rows the caller may not read, so only the refused
 * write can tell.
 */
export const isActiveBlindTestConflict = (error: unknown): boolean =>
  isPgConstraintError(error, PG_ERROR.UNIQUE_VIOLATION, ACTIVE_SLOT_INDEX);

/** The author's points replace the proposed ones and the test goes on. */
export const confirmBlindTestPoints = async (
  tx: Transaction,
  key: BlindTestKey,
  points: SkillBlindTestPoint[],
  recordAuditEvent: AuditRecorder,
): Promise<boolean> => {
  const { ciphertext, iv } = await seal(key.organizationId, points);
  const now = new Date();
  const changed = await transition({
    tx,
    spec: SKILL_BLIND_TEST_TRANSITIONS,
    id: key.id,
    options: {
      from: ["awaiting_points"],
      to: "queued",
      set: {
        pointsCiphertext: ciphertext,
        pointsIv: iv,
        pointsConfirmedAt: now,
        updatedAt: now,
      },
    },
    recordTransitionAuditEvent: requestAudit(
      key,
      { status: "queued", pointCount: points.length },
      recordAuditEvent,
    ),
  });
  return changed.type === "transitioned";
};

/** A failed or stopped test continues from the first step it lacks. */
export const requeueBlindTest = async (
  tx: Transaction,
  key: BlindTestKey,
  recordAuditEvent: AuditRecorder,
): Promise<boolean> => {
  const changed = await transition({
    tx,
    spec: SKILL_BLIND_TEST_TRANSITIONS,
    id: key.id,
    options: {
      from: ["failed", "stopped"],
      to: "queued",
      set: { errorCode: null, finishedAt: null, updatedAt: new Date() },
    },
    recordTransitionAuditEvent: requestAudit(
      key,
      { status: "queued" },
      recordAuditEvent,
    ),
  });
  return changed.type === "transitioned";
};

export const stopBlindTest = async (
  tx: Transaction,
  key: BlindTestKey,
  recordAuditEvent: AuditRecorder,
): Promise<boolean> => {
  const changed = await transition({
    tx,
    spec: SKILL_BLIND_TEST_TRANSITIONS,
    id: key.id,
    options: {
      from: SKILL_BLIND_TEST_ACTIVE_STATUSES,
      to: "stopped",
      set: { finishedAt: new Date(), updatedAt: new Date() },
    },
    recordTransitionAuditEvent: requestAudit(
      key,
      { status: "stopped" },
      recordAuditEvent,
    ),
  });
  return changed.type === "transitioned";
};

/** Sets or clears the author's word on one verdict of a finished test. */
export const decideBlindTestPoint = async (
  tx: Transaction,
  key: BlindTestKey,
  { answer, decision, pointId }: SkillBlindTestDecisionChange,
  recordAuditEvent: AuditRecorder,
): Promise<Record<string, SkillBlindTestDecision> | null> => {
  const decisionKey = blindTestDecisionKey({ answer, pointId });
  const decisions: SQL =
    decision === null
      ? sql`${skillBlindTests.decisions} - ${decisionKey}::text`
      : sql`${skillBlindTests.decisions} || jsonb_build_object(${decisionKey}::text, ${decision}::text)`;
  const updated = (
    await tx
      .update(skillBlindTests)
      .set({ decisions, updatedAt: new Date() })
      .where(and(ownBlindTest(key), eq(skillBlindTests.status, "completed")))
      .returning({ decisions: skillBlindTests.decisions })
  ).at(0);
  if (updated === undefined) {
    return null;
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.SKILL_BLIND_TEST,
    resourceId: key.id,
    metadata: { answer, pointId, decision },
  });
  return updated.decisions;
};

/** Deletes a test under its matter's hold fence; false when there is none. */
export const deleteBlindTest = async (
  tx: Transaction,
  key: BlindTestKey,
  recordAuditEvent: AuditRecorder,
): Promise<Result<boolean, LegalHoldActiveError>> => {
  const state = await readBlindTestState(tx, key);
  if (state === null) {
    return Result.ok(false);
  }
  const hold = await requireNoHold({
    tx,
    organizationId: key.organizationId,
    target: { type: "matter", workspaceId: state.workspaceId },
  });
  if (Result.isError(hold)) {
    return Result.err(hold.error);
  }
  const deleted = await tx
    .delete(skillBlindTests)
    .where(ownBlindTest(key))
    .returning({ id: skillBlindTests.id });
  if (deleted.length === 0) {
    return Result.ok(false);
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.DELETE,
    resourceType: AUDIT_RESOURCE_TYPE.SKILL_BLIND_TEST,
    resourceId: key.id,
    metadata: {},
  });
  return Result.ok(true);
};

/**
 * Takes the author's own tests of a skill away with it, unless a legal hold
 * keeps them. The rows of other members are not theirs to read or delete: the
 * sweep removes every test left without its skill.
 */
export const deleteOwnTestsOfSkill = async (
  tx: Transaction,
  {
    organizationId,
    skillId,
    userId,
  }: BlindTestOwner & { skillId: SafeId<"agentSkill"> },
  recordAuditEvent: AuditRecorder,
): Promise<void> => {
  await shareLegalHoldFences({ tx, organizationIds: [organizationId] });
  const deleted = await tx
    .delete(skillBlindTests)
    .where(
      and(
        eq(skillBlindTests.skillId, skillId),
        eq(skillBlindTests.organizationId, organizationId),
        eq(skillBlindTests.userId, userId),
        not(skillBlindTestHeld),
      ),
    )
    .returning({
      id: skillBlindTests.id,
      workspaceId: skillBlindTests.workspaceId,
    });
  if (deleted.length > 0) {
    await recordAuditEvent(
      tx,
      deleted.map((test) => ({
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.SKILL_BLIND_TEST,
        resourceId: test.id,
        workspaceId: test.workspaceId,
        metadata: { reason: "skill_deleted" },
      })),
    );
  }
};

export const requireStep = <T>(value: T | null, step: BlindTestStep): T =>
  value ?? panic(`A blind test step ran before ${step} was stored`);
