import { panic, Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import type { DesktopBillingDraftRequest } from "@stll/api-contract/desktop-billing-drafts";
import {
  DESKTOP_BILLING_DRAFT_LIMITS,
  DESKTOP_BILLING_DRAFT_REFUSAL_CODE,
} from "@stll/api-contract/desktop-billing-drafts";
import { Temporal } from "@stll/time";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db-types";
import { contacts } from "@/api/db/schema";
import { loadOrgAISettings } from "@/api/lib/ai-config-loader";
import {
  extractBillingGuidelineSections,
  isFirmGuidelineFile,
  loadBillingGuidelines,
} from "@/api/lib/billing/billing-guidelines";
import type { SafeId } from "@/api/lib/branded-types";
import { readLeading } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { brandValidatedWorkspaceId } from "@/api/lib/safe-id-boundaries";

import { draftingModeFor } from "./billing-draft-mode";

type BillingCodeNameRow = {
  workspaceId: SafeId<"workspace"> | null;
  type: "task" | "activity";
  code: string;
  label: string;
};

/**
 * The code names each matter offers: its own, then the firm's that it does
 * not override with a code of the same type and literal.
 */
const matterCodeNames = (
  rows: readonly BillingCodeNameRow[],
  matterIds: readonly SafeId<"workspace">[],
) => {
  const own = new Set(
    rows.flatMap((row) =>
      row.workspaceId === null
        ? []
        : [`${row.workspaceId}\n${row.type}\n${row.code}`],
    ),
  );
  return rows.flatMap((row) => {
    const name = { type: row.type, code: row.code, name: row.label };
    if (row.workspaceId !== null) {
      return [{ matterId: row.workspaceId, ...name }];
    }
    return matterIds.flatMap((matterId) =>
      own.has(`${matterId}\n${row.type}\n${row.code}`)
        ? []
        : [{ matterId, ...name }],
    );
  });
};

export const BILLING_DRAFT_CONTEXT_LIMITS = {
  historyDays: 90,
  earlierEntries: 200,
  candidateMatters: 20,
  promptCharacters: 100_000,
  timeoutMs: 60_000,
} as const;

type LoadBillingDraftContextOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  body: DesktopBillingDraftRequest;
  /** The caller's own drafting preference, read with the drafting gate. */
  preference: string | null;
};

type SafeDbTx = Parameters<Parameters<SafeDb>[0]>[0];

type LoadBillingDraftMattersOptions = Pick<
  LoadBillingDraftContextOptions,
  "organizationId"
> & {
  tx: SafeDbTx;
  matterIds: SafeId<"workspace">[];
};

const loadBillingDraftMatters = async ({
  tx,
  organizationId,
  matterIds,
}: LoadBillingDraftMattersOptions) => {
  const selected = await tx.query.workspaces.findMany({
    where: {
      id: { in: matterIds },
      organizationId: { eq: organizationId },
      status: { eq: "active" },
    },
    columns: {
      id: true,
      name: true,
      clientId: true,
      billingNarrativeLanguage: true,
    },
    limit: matterIds.length,
  });
  if (selected.length !== matterIds.length) {
    return Result.err(
      new HandlerError({
        status: 403,
        code: DESKTOP_BILLING_DRAFT_REFUSAL_CODE.matterUnavailable,
        message: "Selected matter is unavailable",
      }),
    );
  }
  const candidates = await readLeading(
    (limit) =>
      tx.query.workspaces.findMany({
        where: {
          organizationId: { eq: organizationId },
          status: { eq: "active" },
        },
        columns: {
          id: true,
          name: true,
          clientId: true,
          billingNarrativeLanguage: true,
        },
        orderBy: { lastActivityAt: "desc", id: "asc" },
        limit,
      }),
    BILLING_DRAFT_CONTEXT_LIMITS.candidateMatters,
  );
  const matterRows = Array.from(
    new Map([...selected, ...candidates].map((row) => [row.id, row])).values(),
  );
  const allClientIds = Array.from(
    new Set(matterRows.flatMap(({ clientId }) => (clientId ? [clientId] : []))),
  );
  const formats =
    allClientIds.length === 0
      ? []
      : await tx
          .select({ id: contacts.id, format: contacts.timeBillingFormat })
          .from(contacts)
          .where(
            and(
              eq(contacts.organizationId, organizationId),
              inArray(contacts.id, allClientIds),
            ),
          )
          .limit(allClientIds.length);
  const formatsById = new Map(formats.map(({ id, format }) => [id, format]));
  const matters = matterRows.map(
    ({ id, name, clientId, billingNarrativeLanguage }) => {
      const format =
        clientId === null ? "categories" : formatsById.get(clientId);
      if (format === undefined) {
        return panic("Matter billing client is inaccessible");
      }
      return {
        matterId: id,
        name,
        clientId,
        narrativeLanguage: billingNarrativeLanguage,
        ledesEnabled: format === "ledes",
      };
    },
  );
  return Result.ok({ selected, matters });
};

export const loadBillingDraftContext = async ({
  safeDb,
  organizationId,
  userId,
  body,
  preference,
}: LoadBillingDraftContextOptions) =>
  await Result.gen(async function* () {
    const matterIds = Array.from(
      new Set(
        body.entries.map(({ matterId }) => brandValidatedWorkspaceId(matterId)),
      ),
    );
    if (matterIds.some((id) => id === null)) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Matter identifier is invalid",
        }),
      );
    }
    const validatedMatterIds = matterIds.filter((id) => id !== null);
    const windowEnd = Temporal.Now.plainDateISO().toString();
    const windowStart = Temporal.PlainDate.from(windowEnd)
      .subtract({ days: BILLING_DRAFT_CONTEXT_LIMITS.historyDays })
      .toString();
    const { selected, matters, earlierEntries, aiSettings } =
      yield* Result.await(
        resultTx(
          safeDb,
          async (tx) =>
            await Result.gen(async function* () {
              const { selected: txSelected, matters: txMatters } =
                yield* Result.await(
                  loadBillingDraftMatters({
                    tx,
                    organizationId,
                    matterIds: validatedMatterIds,
                  }),
                );
              const txEarlierEntries = await readLeading(
                (limit) =>
                  tx.query.timeEntries.findMany({
                    where: {
                      organizationId: { eq: organizationId },
                      userId: { eq: userId },
                      workspaceId: { in: validatedMatterIds },
                      dateWorked: { gte: windowStart, lte: windowEnd },
                    },
                    columns: {
                      id: true,
                      workspaceId: true,
                      dateWorked: true,
                      durationMinutes: true,
                      narrative: true,
                      taskCode: true,
                      activityCode: true,
                      activityGroup: true,
                    },
                    orderBy: { dateWorked: "desc", id: "desc" },
                    limit,
                  }),
                BILLING_DRAFT_CONTEXT_LIMITS.earlierEntries,
              );
              const txAISettings = yield* Result.await(
                loadOrgAISettings(tx, { organizationId, userId }),
              );
              return Result.ok({
                selected: txSelected,
                matters: txMatters,
                earlierEntries: txEarlierEntries,
                aiSettings: txAISettings,
              });
            }),
        ),
      );
    const clientIds = Array.from(
      new Set(selected.flatMap(({ clientId }) => (clientId ? [clientId] : []))),
    );
    const shared = {
      earlierEntries: earlierEntries.map((entry) => ({
        id: entry.id,
        dateWorked: entry.dateWorked,
        durationMinutes: entry.durationMinutes,
        narrative: entry.narrative,
        taskCode: entry.taskCode,
        activityCode: entry.activityCode,
        activityGroup: entry.activityGroup,
        matterId:
          entry.workspaceId ??
          panic("Matter-scoped history returned an internal entry"),
      })),
      preference,
      ...aiSettings,
    };
    const files = yield* Result.await(
      loadBillingGuidelines({ safeDb, organizationId, clientIds }),
    );
    if (draftingModeFor(files.some(isFirmGuidelineFile)) === "plain") {
      // A plain description carries no classification, so neither LEDES
      // codes nor activity groups of earlier entries reach the model.
      return Result.ok({
        mode: "plain" as const,
        matters: matters.filter(({ matterId }) =>
          validatedMatterIds.includes(matterId),
        ),
        ...shared,
        earlierEntries: shared.earlierEntries.map(
          ({ id, matterId, dateWorked, durationMinutes, narrative }) => ({
            id,
            matterId,
            dateWorked,
            durationMinutes,
            narrative,
          }),
        ),
      });
    }
    const guidelines = Array.from(
      new Set(files.map(({ fileId }) => fileId)),
      (fileId) => {
        const bindings = files.filter((file) => file.fileId === fileId);
        const file = bindings.at(0);
        if (!file) {
          return panic("Guideline binding disappeared");
        }
        return {
          ...file,
          sections: extractBillingGuidelineSections(file.content),
          ...(bindings.some(({ clientId }) => clientId === null)
            ? {}
            : {
                matterIds: selected
                  .filter(({ clientId }) =>
                    bindings.some((binding) => binding.clientId === clientId),
                  )
                  .map(({ id }) => id),
              }),
        };
      },
    );
    if (guidelines.length > DESKTOP_BILLING_DRAFT_LIMITS.guidelines) {
      return Result.err(
        new HandlerError({
          status: 413,
          message: "Too many billing guideline files in the selected context",
        }),
      );
    }
    // Each guideline goes into the drafting prompt whole.
    if (
      guidelines.some(
        ({ content }) =>
          content.length > LIMITS.agentSkillResourceModelContextMaxChars,
      )
    ) {
      return Result.err(
        new HandlerError({
          status: 413,
          code: DESKTOP_BILLING_DRAFT_REFUSAL_CODE.contextTooLarge,
          message: "A billing guideline file is too large to draft from",
        }),
      );
    }
    // The names the selected LEDES matters' own code lists give their
    // codes, so a review shows what a drafted code means.
    const ledesMatterIds = matters.flatMap(({ matterId, ledesEnabled }) =>
      ledesEnabled && validatedMatterIds.includes(matterId) ? [matterId] : [],
    );
    const codeNames =
      ledesMatterIds.length === 0
        ? []
        : yield* Result.await(
            safeDb((tx) =>
              tx.query.billingCodes.findMany({
                where: {
                  organizationId: { eq: organizationId },
                  active: { eq: true },
                  // A matter's own codes and the firm's, which every matter offers.
                  OR: [
                    { workspaceId: { in: ledesMatterIds } },
                    { workspaceId: { isNull: true } },
                  ],
                },
                columns: {
                  workspaceId: true,
                  type: true,
                  code: true,
                  label: true,
                },
                orderBy: { sortOrder: "asc", id: "asc" },
                // The firm and each matter hold at most this many codes.
                limit:
                  LIMITS.billingCodesPerOwner * (ledesMatterIds.length + 1),
              }),
            ),
          );
    return Result.ok({
      mode: "guided" as const,
      matters,
      guidelines,
      codeNames: matterCodeNames(codeNames, ledesMatterIds),
      ...shared,
    });
  });
