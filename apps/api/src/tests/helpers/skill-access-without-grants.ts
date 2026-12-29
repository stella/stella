import type { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";

type SkillFacts = {
  scope: "private" | "team";
  /** The person asking wrote the skill. */
  isAuthor: boolean;
  binding: "none" | "matter" | "client";
  /** They reach the matter, or a matter of the client, it is bound to. */
  reached: boolean;
  enabled: boolean;
  /** Its text may be edited at all: not a skill that ships with the product. */
  editableOrigin: boolean;
};

/**
 * What each role could do with a skill before grants decided it, written down
 * from the rule of that release. Default grants must reproduce it exactly:
 * the people who used a skill keep it, and nobody gains one.
 */
export const skillAccessWithoutGrants = (
  role: (typeof ORGANIZATION_ROLE_NAMES)[number],
  { binding, editableOrigin, enabled, isAuthor, reached, scope }: SkillFacts,
) => {
  const manages = role === "owner" || role === "admin";
  const writes = manages || role === "member";
  const see = (binding === "none" || reached) && (scope === "team" || isAuthor);
  const write =
    see &&
    (scope === "team"
      ? manages || (writes && isAuthor && binding === "matter")
      : writes && isAuthor && (binding !== "client" || manages));
  return {
    see,
    use: see && (scope === "private" || enabled || (write && editableOrigin)),
    edit: write,
    delete: write,
  };
};
