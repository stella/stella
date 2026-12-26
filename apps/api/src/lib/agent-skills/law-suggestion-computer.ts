import { panic, Result } from "better-result";

import {
  type LawMember,
  readAgreedMembers,
  readMembersToAsk,
} from "@/api/lib/agent-skills/law-member-computers";
import {
  type ActionPlaceDeps,
  type ComputerGap,
  type ComputerSide,
  readComputerSide,
} from "@/api/lib/ai-execution/action-place";
import { actionPlaceDeps } from "@/api/lib/ai-execution/action-place-deps";
import type { SafeId } from "@/api/lib/branded-types";
import { createRootMembershipSafeDb } from "@/api/lib/root-scoped-db";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

/** Whether a member may use AI, and whether their computer takes a draft now. */
export type ReadLawComputer = (member: LawMember) => Promise<ComputerSide>;

export const readLawComputerSide = async (
  member: LawMember,
  deps: Pick<
    ActionPlaceDeps,
    "control" | "readAccess" | "readSeat"
  > = actionPlaceDeps(createRootMembershipSafeDb(member)),
): Promise<ComputerSide> =>
  Result.isError(await deps.readSeat(member))
    ? { type: "gap", gap: { type: "no_acting_member" } }
    : await readComputerSide(deps, {
        ...member,
        actionKind: "skills.suggest-law-change",
      });

export type LawComputerChoice =
  | { type: "member"; member: LawMember }
  /** No computer takes it; `resumesAt` is when a member's stop ends. */
  | { type: "none"; gap: ComputerGap; resumesAt: Date | null };

type ChooseLawComputerOptions = {
  organizationId: SafeId<"organization">;
  /** The skill's author, who is asked first. */
  authorId: SafeId<"user">;
  mayEdit: (userId: SafeId<"user">) => Promise<boolean>;
  readComputer: ReadLawComputer;
  now: Date;
};

/**
 * The member whose computer writes a draft: one who agreed, may edit the skill
 * now and has a computer that takes it. Otherwise why there is none.
 */
export const chooseLawComputer = async (
  db: SchedulerDb,
  {
    organizationId,
    authorId,
    mayEdit,
    readComputer,
    now,
  }: ChooseLawComputerOptions,
): Promise<LawComputerChoice> => {
  let gap: ComputerGap | null = null;
  const userIds = await readMembersToAsk(db, { organizationId, authorId, now });
  for (const userId of userIds) {
    // db-await-in-loop: members are asked in turn, and the first ready one ends it
    if (!(await mayEdit(userId))) {
      gap ??= { type: "no_acting_member" };
      continue;
    }
    // db-await-in-loop: members are asked in turn, and the first ready one ends it
    const side = await readComputer({ organizationId, userId });
    if (side.type === "computer") {
      return { type: "member", member: { organizationId, userId } };
    }
    gap = side.gap;
  }
  const agreed = await readAgreedMembers(db, organizationId, now);
  switch (agreed.type) {
    case "none":
      return {
        type: "none",
        gap: { type: "no_acting_member" },
        resumesAt: null,
      };
    case "stopped":
      return {
        type: "none",
        gap: { type: "stopped_by_member" },
        resumesAt: agreed.resumesAt,
      };
    case "some":
      return {
        type: "none",
        gap: gap ?? { type: "not_connected" },
        resumesAt: agreed.resumesAt,
      };
    default:
      agreed satisfies never;
      return panic("Unknown agreement of an organization's members");
  }
};
