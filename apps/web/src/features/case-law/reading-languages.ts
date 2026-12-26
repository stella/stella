import { caseLawReadingLanguages } from "@stll/api-contract/case-law-reading-languages";

import {
  useKnownPracticeJurisdictions,
  usePracticeJurisdictions,
} from "@/hooks/use-practice-jurisdictions";
import { getMessageLocale } from "@/i18n/i18n-store";
import { useMessageLocale } from "@/i18n/message-locale";

/**
 * The reading languages a caller outside React knows: the UI language, then
 * English. A route loader reads with these; the page that renders the rows
 * asks again with the reader's practice jurisdictions once it has them.
 */
export const defaultCaseLawReadingLanguages = (): readonly string[] =>
  caseLawReadingLanguages({ callerLanguage: getMessageLocale() });

/**
 * The reader's languages, most preferred first: the UI language, then the
 * languages of their organization's practice jurisdictions, then English. A
 * reader without an account, or whose settings have not arrived, has the UI
 * language and English. Every surface that shows one version of a
 * multilingual decision orders the versions by this.
 */
export const useCaseLawReadingLanguages = (): readonly string[] => {
  const uiLocale = useMessageLocale();
  const practiceJurisdictions = usePracticeJurisdictions();
  return caseLawReadingLanguages({
    callerLanguage: uiLocale,
    practiceJurisdictions,
  });
};

/** The same languages from what the page knows already, asking the server for
 *  nothing (`useKnownPracticeJurisdictions`). */
export const useKnownReadingLanguages = (): readonly string[] =>
  caseLawReadingLanguages({
    callerLanguage: useMessageLocale(),
    practiceJurisdictions: useKnownPracticeJurisdictions(),
  });
