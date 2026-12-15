import { getTranslator } from "../i18n/translate";
import type { SupportedLang } from "../i18n/translate";

export const subject = (
  lang: SupportedLang,
  { actorName }: { actorName: string },
) => getTranslator(lang)("taskAssignedEmail.subject", { actorName });
