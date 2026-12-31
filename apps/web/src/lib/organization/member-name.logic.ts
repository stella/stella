/**
 * The name a person types to confirm something about a member, or null for an
 * account without one: some have none, and some repeat their e-mail address.
 */
export const memberNameToType = (name: string): string | null => {
  const trimmed = name.trim();
  return trimmed === "" || trimmed.includes("@") ? null : trimmed;
};
