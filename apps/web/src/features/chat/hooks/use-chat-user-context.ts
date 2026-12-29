import { documentAuthorName } from "@stll/api-contract/document-comment";

import { selectLoadedLang, useI18nStore } from "@/i18n/i18n-store";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";

export type ChatUserContext = {
  userName: string;
  locale: string;
  timezone: string;
  wordEditAuthorName: string;
  wordEditShortcut: string;
};

const BROWSER_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

type WordEditUser = {
  wordEditShortcut?: string | null | undefined;
};

export const getWordEditShortcut = (user: WordEditUser): string =>
  user.wordEditShortcut?.trim() ?? "";

/** Collect user context for the chat transport. */
export const useChatUserContext = (): ChatUserContext => {
  const user = useAuthenticatedUser();
  // Base language (e.g. "ar"), not the formatting locale with -u- extensions.
  const locale = useI18nStore(selectLoadedLang);
  return {
    userName: user.name ?? "",
    locale,
    timezone: BROWSER_TIMEZONE,
    wordEditAuthorName: documentAuthorName(user),
    wordEditShortcut: getWordEditShortcut(user),
  };
};
