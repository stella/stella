/**
 * Why an email request with a picked skill was refused: the skill needs the
 * chat (tools, files, or more instructions than one request carries), or the
 * person can no longer use it. The add-in says so in its own language.
 */
export const EMAIL_SKILL_REFUSAL_CODE = {
  needsChat: "email_skill_needs_chat",
  notFound: "email_skill_not_found",
} as const;
