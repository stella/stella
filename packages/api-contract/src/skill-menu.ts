import { panic } from "better-result";

/** Where a skill a menu offers comes from. */
export type SkillMenuScope = "built-in" | "private" | "team";

type SkillMenuPosition = {
  id: string;
  scope: SkillMenuScope;
  slug: string;
};

/**
 * The order installed skills stand in, in every menu that offers them: the
 * person's own first, then the team's, each by slug. The most a menu holds is
 * counted in this order too, so it decides which skills are offered at all.
 */
export const compareSkillMenuPosition = (
  left: SkillMenuPosition,
  right: SkillMenuPosition,
): number =>
  scopePriority(left.scope) - scopePriority(right.scope) ||
  compareText(left.slug, right.slug) ||
  compareText(left.id, right.id);

/**
 * The parts of a skill menu, top to bottom: skills with a command of their
 * own, the ones stella ships, and the other installed ones.
 */
export const joinSkillMenu = <Command, Skill>({
  builtIn,
  installed,
  withCommand,
}: {
  builtIn: readonly Skill[];
  installed: readonly Skill[];
  withCommand: readonly Command[];
}): (Command | Skill)[] => [...withCommand, ...builtIn, ...installed];

const scopePriority = (scope: SkillMenuScope): number => {
  switch (scope) {
    case "private":
      return 0;
    case "team":
      return 1;
    case "built-in":
      return 2;
    default:
      scope satisfies never;
      return panic(`Unhandled scope: ${String(scope)}`);
  }
};

const compareText = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
};
