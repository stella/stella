import { panic, Result } from "better-result";

import {
  CONNECTED_MEMBERS_PER_READ,
  type LawMember,
  readAgreedMembers,
  readMembersToAsk,
} from "@/api/lib/agent-skills/law-member-computers";
import { LAW_REVISION_ACTION } from "@/api/lib/agent-skills/law-proposal-draft";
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
        ...LAW_REVISION_ACTION,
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
  /** Members whose call was refused in this try: others go before it ends. */
  refused?: readonly SafeId<"user">[];
  /** Members read at once; a try goes on until it looked at every one. */
  page?: number;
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
    refused = [],
    page = CONNECTED_MEMBERS_PER_READ,
  }: ChooseLawComputerOptions,
): Promise<LawComputerChoice> => {
  const sideOf = async (userId: SafeId<"user">): Promise<ComputerSide> =>
    (await mayEdit(userId))
      ? await readComputer({ organizationId, userId })
      : { type: "gap", gap: { type: "no_acting_member" } };
  let gap: ComputerGap | null = null;
  const asked = [...refused];
  let next: SafeId<"user">[];
  do {
    // db-await-in-loop: the next page leaves out everybody looked at before
    next = await readMembersToAsk(db, {
      organizationId,
      authorId,
      asked,
      limit: page,
      now,
    });
    for (const userId of next) {
      asked.push(userId);
      // db-await-in-loop: members are asked in turn, and the first ready one ends it
      const side = await sideOf(userId);
      if (side.type === "computer") {
        return { type: "member", member: { organizationId, userId } };
      }
      // What a computer says goes before a member who may not write it.
      if (gap === null || side.gap.type !== "no_acting_member") {
        gap = side.gap;
      }
    }
  } while (next.length === page);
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
