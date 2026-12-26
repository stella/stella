import { usePageGrant } from "@/hooks/use-permission-grant";

/**
 * Whether the reader may change a contact. Every editor on the contact page
 * asks this and shows its value as a plain fact without it. A role that only
 * failed to refresh keeps the last answer, so no draft leaves with it.
 */
export const useCanEditContact = (): boolean =>
  usePageGrant({ contact: ["update"] }).type === "granted";
