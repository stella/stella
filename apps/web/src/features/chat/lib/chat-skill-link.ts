import { Result } from "better-result";
import * as v from "valibot";

import type { OutlookAISkill } from "@stll/api-contract/outlook-ai";

import type { ActiveSkillChatContext } from "@/components/inspector/inspector-active-skill";
import { routeSearchSchema } from "@/route-search-params";

// Preserve a malformed selection as a refusal, including a bad matter on
// an otherwise valid link. Dropping just the matter would change the scope.
export const newChatSearch = routeSearchSchema({
  skill: v.optional(
    v.fallback(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)), ""),
  ),
  matter: v.optional(v.fallback(v.pipe(v.string(), v.uuid()), "")),
});

type Selection =
  | { type: "empty" | "unavailable" }
  | {
      type: "selected";
      workspaceId: string | null;
      activeSkill: ActiveSkillChatContext;
    };

type Menu = {
  skills: readonly OutlookAISkill[];
  unavailable: readonly { skillId: string }[];
  unavailableHere: readonly { skillId: string }[];
};

/** A link supplies no skill name, instructions, or permission to run it. */
export const resolveChatLink = async (
  { skill, matter }: v.InferOutput<typeof newChatSearch>,
  read: (workspaceId: string | null) => Promise<Menu>,
): Promise<Selection> => {
  if (skill === undefined && matter === undefined) {
    return { type: "empty" };
  }
  if (!skill || matter === "") {
    return { type: "unavailable" };
  }
  const workspaceId = matter ?? null;
  const menu = await Result.tryPromise(async () => await read(workspaceId));
  if (Result.isError(menu)) {
    return { type: "unavailable" };
  }
  const entry = menu.value.skills.find(
    ({ chat }) => chat.id === skill && chat.workspaceId === workspaceId,
  );
  if (
    !entry ||
    [...menu.value.unavailable, ...menu.value.unavailableHere].some(
      ({ skillId }) => skillId === (entry.installedId ?? entry.slug),
    )
  ) {
    return { type: "unavailable" };
  }
  return {
    type: "selected",
    workspaceId,
    activeSkill: {
      skillName: entry.slug,
      skillDisplayName: entry.name,
      ...(entry.installedId === null ? {} : { skillId: entry.installedId }),
    },
  };
};
