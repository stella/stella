import { useId } from "react";

import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  ANSWER_LANGUAGE_OF_QUESTION,
  CHAT_ANSWER_LANGUAGES,
  isChatAnswerLanguage,
} from "@stll/locales";
import type { ChatAnswerLanguage } from "@stll/locales";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow } from "@stll/ui/settings";

import { LANG_ENDONYMS } from "@/i18n/i18n-store";
import { createUserUpdateMutation } from "@/lib/account/update-user";
import { accountSessionOptions, sessionOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { notifyUserError } from "@/lib/errors/user-toast";

/** The account's chat answer language: the question's, or one fixed UI
 *  language. Reader answers keep their own choice in the reader. */
export const ChatAnswerLanguageRow = () => {
  const t = useTranslations();
  const selectId = useId();
  const queryClient = useQueryClient();
  const user = useAuthenticatedUser();
  const { data: session } = useSuspenseQuery(accountSessionOptions);
  const update = useMutation({
    mutationFn: createUserUpdateMutation({
      queryClient,
      owner: { userId: user.id, organizationId: user.activeOrganizationId },
      input: (chatAnswerLanguage: ChatAnswerLanguage) => ({
        chatAnswerLanguage,
      }),
    }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: sessionOptions.queryKey,
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
  const saved = session?.user.chatAnswerLanguage;
  // A session without the field predates it and follows the question.
  const savedLanguage = isChatAnswerLanguage(saved)
    ? saved
    : ANSWER_LANGUAGE_OF_QUESTION;
  const selected = update.isPending ? update.variables : savedLanguage;
  const labelOf = (language: ChatAnswerLanguage) =>
    language === ANSWER_LANGUAGE_OF_QUESTION
      ? t("settings.account.chatAnswerLanguageQuestion")
      : LANG_ENDONYMS[language];

  return (
    <SettingsRow
      description={t("settings.account.chatAnswerLanguageDescription")}
      title={
        <Label className="text-sm font-medium" htmlFor={selectId}>
          {t("settings.account.chatAnswerLanguage")}
        </Label>
      }
    >
      <Select
        disabled={update.isPending}
        onValueChange={(next) => {
          if (isChatAnswerLanguage(next) && next !== selected) {
            update.mutate(next);
          }
        }}
        value={selected}
      >
        <SelectTrigger className="w-56" id={selectId}>
          <SelectValue>{labelOf(selected)}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {CHAT_ANSWER_LANGUAGES.map((language) => (
            <SelectItem key={language} value={language}>
              {labelOf(language)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </SettingsRow>
  );
};
