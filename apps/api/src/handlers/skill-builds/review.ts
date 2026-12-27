import { Result } from "better-result";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { Temporal } from "@stll/time";

import {
  expectedCopyVersionSchema,
  skillConflict,
} from "@/api/lib/agent-skills/copy-version";
import { lockSkillFolder } from "@/api/lib/agent-skills/edit-skill";
import { readReviewWordings } from "@/api/lib/agent-skills/law-history";
import {
  readSkillCopy,
  readSkillFolder,
  skillNotFound,
} from "@/api/lib/agent-skills/skill-folder";
import { writeCitationReview } from "@/api/lib/agent-skills/skill-folder-write";
import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  type HandlerConfig,
} from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import { organizationResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import { reviewState } from "./review-state";
import { skillBuildSkillParamsSchema } from "./schema";

const readConfig = {
  effect: "read",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: skillBuildSkillParamsSchema,
} satisfies HandlerConfig;

export const readCitationReview = createSafeRootHandler(
  readConfig,
  async function* ({ params: { skillId }, safeDb, session, user, memberRole }) {
    const organizationId = session.activeOrganizationId;
    const result = yield* Result.await(
      safeDb(
        async (tx) =>
          await readSkillCopy(
            tx,
            { skillId, organizationId, state: "published" },
            async (folder) =>
              await reviewState(tx, folder, { userId: user.id, memberRole }),
          ),
      ),
    );
    const { contents } = yield* result;
    const withWording = async () => {
      const view = contents?.view;
      if (!view) {
        return null;
      }
      const pins = view.items.flatMap(({ source }) => (source ? [source] : []));
      const readings = pins.length
        ? await readReviewWordings(pins, legislationPublicReadDb)
        : null;
      const items = view.items.map((item) => {
        const { source } = item;
        const reading =
          source && readings?.get(source.documentId)?.get(source.anchor);
        return {
          ...item,
          wording: reading?.type === "found" ? reading.text : null,
        };
      });
      return { ...view, items };
    };
    return Result.ok({ review: await withWording() });
  },
);

const writeConfig = {
  effect: "write",
  contract: "replace",
  aggregateMutation: { type: "aggregate", aggregates: ["agentSkill"] },
  precondition: { type: "revision", fields: ["expectedCopyVersion"] },
  permissions: { agentSkill: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: organizationResourceSetUpdates(RESOURCE_TYPE.AGENT_SKILL),
  mcp: { type: "internal", reason: "human_confirmation" },
  params: skillBuildSkillParamsSchema,
  body: v.strictObject({
    expectedCopyVersion: expectedCopyVersionSchema,
    key: v.pipe(v.string(), v.length(64)),
    checked: v.boolean(),
  }),
} satisfies HandlerConfig;

export default createSafeRootHandler(
  writeConfig,
  async function* ({
    params: { skillId },
    safeDb,
    session,
    user,
    memberRole,
    body,
    recordAuditEvent,
  }) {
    const organizationId = session.activeOrganizationId;
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const locked = await lockSkillFolder(tx, { skillId, organizationId });
        if (Result.isError(locked)) {
          return Result.err(locked.error);
        }
        return Result.gen(async function* () {
          const folder = yield* Result.await(
            readSkillFolder(tx, {
              skillId,
              organizationId,
              state: "published",
            }),
          );
          const state = yield* Result.await(
            reviewState(tx, folder, { userId: user.id, memberRole }),
          );
          if (!state?.view.canCheck) {
            return Result.err(skillNotFound());
          }
          const { snapshot, rows } = state;
          const conflict = skillConflict(
            folder.copyVersion,
            body.expectedCopyVersion,
          );
          if (conflict) {
            return Result.err(conflict);
          }
          const match = rows.find((row) => row.key === body.key);
          if (!match || body.checked === (match.checkedAt !== null)) {
            return Result.err(
              new HandlerError({
                status: 409,
                code: VERSION_CONFLICT_ERROR_CODE,
                message: "Read the current citation before confirming it.",
              }),
            );
          }
          const checkedAt = body.checked
            ? Temporal.Now.instant().toString()
            : null;
          const anchors = snapshot.anchors.map((anchor, index) =>
            index === match.index
              ? { ...anchor, checkedAt, revision: anchor.revision + 1 }
              : anchor,
          );
          await writeCitationReview(
            tx,
            folder.published,
            {
              review: { ...snapshot, anchors },
              key: match.auditKey,
              old: match.checkedAt,
              checkedAt,
            },
            recordAuditEvent,
          );
          return Result.ok({ checkedAt });
        });
      }),
    );
    return result;
  },
);
