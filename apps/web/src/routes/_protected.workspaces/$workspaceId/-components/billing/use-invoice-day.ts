import { useOrganizationToday } from "@/lib/organization/organization-today";

/** Only show aging when the organization's billing day is available.
 * A failed refresh can leave the previous time zone in the cache. */
export const useInvoiceDay = () => {
  const day = useOrganizationToday();
  const today =
    day.type === "items" && day.refetchError === undefined ? day.items : null;
  return { day, today };
};
