import { stellaToast } from "@stll/ui/toast";

import { getTranslator } from "@/i18n/translator";
import type { TranslationKey } from "@/i18n/types";
import { deviceStorage } from "@/lib/account/browser-storage";

/** What ended an organization's page, said again by the page after it. */
const DEPARTURE_TITLES = {
  leave: "admin.organizationLeft",
  delete: "admin.organizationDeleted",
} as const satisfies Record<string, TranslationKey>;

export type OrganizationDeparture = keyof typeof DEPARTURE_TITLES;

const NEXT_DOCUMENT_NOTICE_KEY = "stella.next-document-notice";

const isDeparture = (value: string | null): value is OrganizationDeparture =>
  value !== null && Object.hasOwn(DEPARTURE_TITLES, value);

/** Has the document that replaces this one confirm the departure. */
export const confirmInNextDocument = (departure: OrganizationDeparture) => {
  deviceStorage("session").setItem(NEXT_DOCUMENT_NOTICE_KEY, departure);
};

/** Shows, once, what the document before this one left to say. */
export const showNoticeOfPreviousDocument = () => {
  const storage = deviceStorage("session");
  const departure = storage.getItem(NEXT_DOCUMENT_NOTICE_KEY);
  storage.removeItem(NEXT_DOCUMENT_NOTICE_KEY);
  if (isDeparture(departure)) {
    stellaToast.success(getTranslator()(DEPARTURE_TITLES[departure]));
  }
};
