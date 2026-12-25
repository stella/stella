import { readPageMember } from "@/lib/account/page-document";

/**
 * The organization a matter's reads belong to: the one this document shows
 * from its first page to its last, whatever the session has open meanwhile.
 * Null while the document belongs to nobody (a sign-in step, a visitor's page).
 */
export const pageOrganizationId = (): string | null =>
  readPageMember()?.organizationId ?? null;
