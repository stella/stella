import { stripDirectionalControls } from "@stll/ui/bidi-text";

/**
 * The name a person types to confirm something about a member, or null for an
 * account without one: some have none, and some repeat their e-mail address.
 */
export const memberNameToType = (name: string): string | null => {
  const visible = stripDirectionalControls(name).trim();
  return visible === "" || visible.includes("@") ? null : visible;
};
